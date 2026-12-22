// System audio and microphone capture for GPU recordings: docs/native-audio.md.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <ole2.h>
#include <initguid.h> // After ole2.h, whose GUIDs it would redefine; it gives the property keys below storage.
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audiosessiontypes.h>
#include <functiondiscoverykeys_devpkey.h>
#include <ks.h>
#include <ksmedia.h>
#include <wrl/client.h>
#include <emmintrin.h>
#include <wrl/implements.h>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {

constexpr double TICKS_PER_SECOND = 1e7; // WASAPI reports performance counter times in 100 ns units.
constexpr double BLOCK_SECONDS = 0.04;
/** How long a block waits for a source that has no data for it; loopback has none while nothing plays. */
constexpr double WAIT_SECONDS = 0.1;
/** A packet further than this from its expected place starts a new run there instead of being pulled in. */
constexpr double GAP_SECONDS = 0.02;
constexpr double DRIFT_CORRECTION_SECONDS = 10;
constexpr double MAX_DRIFT = 0.002;
/** Rides out a game that takes every core; WASAPI drops packets beyond it. */
constexpr REFERENCE_TIME DEVICE_BUFFER = 5'000'000;
constexpr DWORD REOPEN_MS = 500;

double ticksNow() {
    static const double frequency = [] { LARGE_INTEGER f; QueryPerformanceFrequency(&f); return static_cast<double>(f.QuadPart); }();
    LARGE_INTEGER counter;
    QueryPerformanceCounter(&counter);
    return static_cast<double>(counter.QuadPart) * TICKS_PER_SECOND / frequency;
}

// ---- Messages to the app ----

enum class Message : uint32_t { Pcm = 0, Event = 1 };

/** Writes messages on its own thread, so a busy reader never delays the devices. */
class Output {
public:
    explicit Output(size_t limit) : limit(limit), handle(GetStdHandle(STD_OUTPUT_HANDLE)), writer([this] { run(); }) {}
    ~Output() {
        { std::lock_guard lock(mutex); closing = true; }
        wake.notify_one();
        writer.join();
    }
    void send(Message type, double milliseconds, const void* payload, size_t bytes) {
        std::vector<char> message(16 + bytes);
        const uint32_t header[] = { static_cast<uint32_t>(type), static_cast<uint32_t>(bytes) };
        memcpy(message.data(), header, 8);
        memcpy(message.data() + 8, &milliseconds, 8);
        memcpy(message.data() + 16, payload, bytes);
        std::lock_guard lock(mutex);
        queued += message.size();
        if (queued > limit) overflowed = true;
        messages.push_back(std::move(message));
        wake.notify_one();
    }
    void event(const std::string& text) { send(Message::Event, ticksNow() / 1e4, text.data(), text.size()); }
    /** The app reads too slowly, or has gone. */
    bool failed() const { return overflowed || broken; }
    bool tooSlow() const { return overflowed; }

private:
    void run() {
        std::unique_lock lock(mutex);
        for (;;) {
            wake.wait(lock, [this] { return closing || !messages.empty(); });
            if (messages.empty() || broken) return;
            const std::vector<char> message = std::move(messages.front());
            messages.pop_front();
            lock.unlock();
            DWORD written = 0;
            const bool ok = WriteFile(handle, message.data(), static_cast<DWORD>(message.size()), &written, nullptr) && written == message.size();
            lock.lock();
            queued -= message.size();
            if (!ok) broken = true;
        }
    }
    const size_t limit;
    const HANDLE handle;
    std::mutex mutex;
    std::condition_variable wake;
    std::deque<std::vector<char>> messages;
    size_t queued = 0;
    bool closing = false;
    std::atomic<bool> overflowed{ false }, broken{ false };
    std::thread writer; // Last: it starts using the members above at once.
};

// ---- Placing device packets on the output timeline ----

/** Windowed-sinc interpolation of mono or stereo frames, 32 taps, for ratios within MAX_DRIFT of 1. */
class Interpolator {
public:
    static constexpr int HALF = 16;
    Interpolator() : table((PHASES + 1) * TAPS) {
        const double pi = 3.14159265358979323846;
        const double cutoff = 0.97;
        for (int phase = 0; phase <= PHASES; ++phase) {
            double sum = 0;
            for (int tap = 0; tap < TAPS; ++tap) {
                const double x = tap - (HALF - 1) - static_cast<double>(phase) / PHASES;
                const double window = 0.42 + 0.5 * std::cos(pi * x / HALF) + 0.08 * std::cos(2 * pi * x / HALF);
                const double sinc = std::abs(x) < 1e-9 ? cutoff : std::sin(pi * cutoff * x) / (pi * x);
                table[phase * TAPS + tap] = static_cast<float>(std::abs(x) >= HALF ? 0 : sinc * window);
                sum += table[phase * TAPS + tap];
            }
            for (int tap = 0; tap < TAPS; ++tap) table[phase * TAPS + tap] /= static_cast<float>(sum);
        }
    }
    void read(const std::vector<float>& frames, unsigned channels, double position, float* out) const {
        const auto whole = static_cast<size_t>(position);
        const double scaled = (position - whole) * PHASES;
        const auto phase = static_cast<size_t>(scaled);
        const auto between = static_cast<float>(scaled - phase);
        const float* a = &table[phase * TAPS];
        const float* b = a + TAPS;
        const float* input = &frames[(whole - (HALF - 1)) * channels];
        // Four taps at a time; in stereo each lane pair of `low` and `high` holds left and right.
        const __m128 blend = _mm_set1_ps(between);
        __m128 low = _mm_setzero_ps(), high = low;
        for (int tap = 0; tap < TAPS; tap += 4) {
            const __m128 at = _mm_loadu_ps(a + tap);
            const __m128 weight = _mm_add_ps(at, _mm_mul_ps(_mm_sub_ps(_mm_loadu_ps(b + tap), at), blend));
            if (channels == 1) { low = _mm_add_ps(low, _mm_mul_ps(weight, _mm_loadu_ps(input + tap))); continue; }
            low = _mm_add_ps(low, _mm_mul_ps(_mm_unpacklo_ps(weight, weight), _mm_loadu_ps(input + tap * 2)));
            high = _mm_add_ps(high, _mm_mul_ps(_mm_unpackhi_ps(weight, weight), _mm_loadu_ps(input + tap * 2 + 4)));
        }
        alignas(16) float sums[4];
        _mm_store_ps(sums, _mm_add_ps(low, high));
        if (channels == 1) out[0] = sums[0] + sums[1] + sums[2] + sums[3];
        else { out[0] = sums[0] + sums[2]; out[1] = sums[1] + sums[3]; }
    }

private:
    static constexpr int TAPS = HALF * 2, PHASES = 512;
    std::vector<float> table;
};

/**
 * One source's samples on the output timeline, where frame n is captured n / rate seconds after the
 * start. Packets arrive with their capture times; reads happen block by block, in order.
 */
class Timeline {
public:
    Timeline(double rate, unsigned channels) : rate(rate), channels(channels) {}

    /** `frame` is where the packet's first sample belongs. */
    void write(const float* samples, size_t count, double frame) {
        const double expected = end + (input.size() / channels - cursor) / step;
        const double error = frame - expected;
        if (!running || std::abs(error) > GAP_SECONDS * rate) start(frame);
        else {
            // Smoothed over about half a second, so jitter in the capture times cannot modulate the pitch.
            // Proportional only: a 100 ppm device settles 1 ms from its measured place.
            drift += (error - drift) * 0.02;
            step = 1 - std::clamp(drift / (rate * DRIFT_CORRECTION_SECONDS), -MAX_DRIFT, MAX_DRIFT);
        }
        input.insert(input.end(), samples, samples + count * channels);
        produce();
    }

    /** Ends the run: another device's first packet takes its exact place instead of counting as drift. */
    void finish() {
        if (!running) return;
        // The interpolator needs frames on both sides, so silence surrounds each run.
        input.insert(input.end(), Interpolator::HALF * channels, 0.f);
        produce();
        running = false;
    }

    /** The first frame without data yet; everything before it can be read. */
    int64_t covered() const { return end; }

    /** Adds frames [from, from + count) times the ramped gain to `out`; frames without data are silent. */
    void read(int64_t from, size_t count, float* out) {
        const int64_t until = from + static_cast<int64_t>(count);
        for (int64_t frame = std::max(from, first); frame < std::min(until, end); ++frame) {
            for (unsigned channel = 0; channel < channels; ++channel) {
                out[(frame - from) * channels + channel] = output[static_cast<size_t>(frame - first) * channels + channel];
            }
        }
        if (until >= end) {
            // The source fell behind the block, so its next packet has to find its place again.
            if (until > end) running = false;
            output.clear();
            first = end = until;
        } else if (until > first) {
            output.erase(output.begin(), output.begin() + static_cast<ptrdiff_t>((until - first) * channels));
            first = until;
        }
    }

private:
    void start(double frame) {
        finish();
        const int64_t next = std::max(end, static_cast<int64_t>(std::ceil(frame)));
        output.insert(output.end(), static_cast<size_t>(next - end) * channels, 0.f);
        end = next;
        step = 1;
        drift = 0;
        cursor = Interpolator::HALF + (next - frame);
        input.assign(Interpolator::HALF * channels, 0.f);
        running = true;
    }
    void produce() {
        static const Interpolator interpolator;
        float sample[2];
        const size_t frames = input.size() / channels;
        for (; cursor + Interpolator::HALF < frames; cursor += step, ++end) {
            interpolator.read(input, channels, cursor, sample);
            for (unsigned channel = 0; channel < channels; ++channel) output.push_back(sample[channel]);
        }
        // A packet older than the last block leaves the cursor beyond the input; keep what follows it.
        const auto used = static_cast<size_t>(std::max(0.0, std::min(std::floor(cursor), static_cast<double>(frames)) - Interpolator::HALF));
        input.erase(input.begin(), input.begin() + static_cast<ptrdiff_t>(used * channels));
        cursor -= used;
    }
    const double rate;
    const unsigned channels;
    std::vector<float> input;  // Device frames around the cursor.
    std::vector<float> output; // Timeline frames [first, end).
    double cursor = 0;         // The device frame that becomes output frame `end`.
    double step = 1;           // Device frames per output frame.
    double drift = 0;          // Smoothed distance of the packets from their expected places, in frames.
    int64_t first = 0, end = 0;
    bool running = false;
};

// ---- Devices ----

struct MicChoice {
    ERole role = eConsole;
    std::wstring name; // Friendly name; empty follows the default device of `role`.
};

/** Raises a flag when Windows names another default device or an endpoint comes or goes. */
class DeviceWatcher : public Microsoft::WRL::RuntimeClass<Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>, IMMNotificationClient> {
public:
    std::atomic<bool> outputChanged{ false }, inputChanged{ false };
    IFACEMETHODIMP OnDefaultDeviceChanged(EDataFlow flow, ERole role, LPCWSTR) override {
        if (flow == eRender && role == eConsole) outputChanged = true;
        if (flow == eCapture) inputChanged = true;
        return S_OK;
    }
    IFACEMETHODIMP OnDeviceAdded(LPCWSTR) override { return S_OK; }
    IFACEMETHODIMP OnDeviceRemoved(LPCWSTR) override { return S_OK; }
    IFACEMETHODIMP OnDeviceStateChanged(LPCWSTR, DWORD) override { return S_OK; }
    IFACEMETHODIMP OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return S_OK; }
};

std::wstring deviceId(IMMDevice* device) {
    LPWSTR id = nullptr;
    if (!device || FAILED(device->GetId(&id))) return L"";
    const std::wstring result = id;
    CoTaskMemFree(id);
    return result;
}

bool boolProperty(IMMDevice* device, const PROPERTYKEY& key) {
    ComPtr<IPropertyStore> store;
    PROPVARIANT value;
    PropVariantInit(&value);
    const bool result = SUCCEEDED(device->OpenPropertyStore(STGM_READ, &store)) && SUCCEEDED(store->GetValue(key, &value)) &&
        value.vt == VT_BOOL && value.boolVal != VARIANT_FALSE;
    PropVariantClear(&value);
    return result;
}

std::wstring friendlyName(IMMDevice* device) {
    ComPtr<IPropertyStore> store;
    PROPVARIANT value;
    PropVariantInit(&value);
    std::wstring name;
    if (SUCCEEDED(device->OpenPropertyStore(STGM_READ, &store)) && SUCCEEDED(store->GetValue(PKEY_Device_FriendlyName, &value)) &&
        value.vt == VT_LPWSTR) name = value.pwszVal;
    PropVariantClear(&value);
    return name;
}

/** An open device whose packets go to its timeline. */
class Source {
public:
    Source(IMMDeviceEnumerator* devices, double rate, unsigned channels, const MicChoice* mic)
        : timeline(rate, channels), devices(devices), rate(rate), channels(channels), mic(mic) {}

    HRESULT open() {
        close();
        ComPtr<IMMDevice> device;
        HRESULT hr = find(&device);
        if (FAILED(hr)) return hr;
        ComPtr<IAudioClient> opening;
        if (FAILED(hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &opening))) return hr;
        // {8943B373-388C-4395-B557-BC6DBAFFAFDB},2: PKEY_Devices_AudioDevice_RawProcessingSupported.
        static const PROPERTYKEY rawSupported = { { 0x8943b373, 0x388c, 0x4395, { 0xb5, 0x57, 0xbc, 0x6d, 0xba, 0xff, 0xaf, 0xdb } }, 2 };
        ComPtr<IAudioClient2> client2;
        if (mic && boolProperty(device.Get(), rawSupported) && SUCCEEDED(opening.As(&client2))) {
            AudioClientProperties properties{};
            properties.cbSize = sizeof(properties);
            properties.eCategory = AudioCategory_Other;
            properties.Options = AUDCLNT_STREAMOPTIONS_RAW;
            client2->SetClientProperties(&properties); // Refusal leaves the driver's own processing on.
        }
        WAVEFORMATEX* mixFormat = nullptr;
        if (FAILED(hr = opening->GetMixFormat(&mixFormat))) return hr;
        deviceChannels = mixFormat->nChannels;
        const DWORD speakers = mixFormat->wFormatTag == WAVE_FORMAT_EXTENSIBLE && mixFormat->cbSize >= 22
            ? reinterpret_cast<WAVEFORMATEXTENSIBLE*>(mixFormat)->dwChannelMask : 0;
        CoTaskMemFree(mixFormat);
        WAVEFORMATEXTENSIBLE format{};
        format.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
        format.Format.nChannels = static_cast<WORD>(deviceChannels);
        format.Format.nSamplesPerSec = static_cast<DWORD>(rate);
        format.Format.wBitsPerSample = 32;
        format.Format.nBlockAlign = static_cast<WORD>(deviceChannels * 4);
        format.Format.nAvgBytesPerSec = format.Format.nSamplesPerSec * format.Format.nBlockAlign;
        format.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
        format.Samples.wValidBitsPerSample = 32;
        format.dwChannelMask = speakers;
        format.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
        // Windows converts the device's rate; its channels stay as they are for mapChannels.
        const DWORD flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY |
            AUDCLNT_STREAMFLAGS_NOPERSIST | (mic ? 0 : AUDCLNT_STREAMFLAGS_LOOPBACK);
        if (FAILED(hr = opening->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, DEVICE_BUFFER, 0, &format.Format, nullptr))) return hr;
        ComPtr<IAudioCaptureClient> reader;
        if (FAILED(hr = opening->GetService(IID_PPV_ARGS(&reader)))) return hr;
        if (FAILED(hr = opening->Start())) return hr;
        client = opening;
        capture = reader;
        openId = deviceId(device.Get());
        weigh(speakers);
        timeline.finish();
        return S_OK;
    }

    void close() {
        if (client) client->Stop();
        capture.Reset();
        client.Reset();
    }

    bool isOpen() const { return capture != nullptr; }

    /** Whether the device this source should use is no longer the one it has open. */
    bool moved() const {
        ComPtr<IMMDevice> device;
        return SUCCEEDED(find(&device)) && deviceId(device.Get()) != openId;
    }

    /** Moves every waiting packet to the timeline, whose frame 0 is `origin`. */
    HRESULT drain(double origin) {
        for (;;) {
            BYTE* data = nullptr;
            UINT32 frames = 0;
            DWORD flags = 0;
            UINT64 position = 0, counter = 0;
            const HRESULT hr = capture->GetBuffer(&data, &frames, &flags, &position, &counter);
            if (FAILED(hr)) return hr;
            if (hr == AUDCLNT_S_BUFFER_EMPTY || !frames) return S_OK;
            samples.assign(static_cast<size_t>(frames) * channels, 0.f);
            if (!(flags & AUDCLNT_BUFFERFLAGS_SILENT)) mapChannels(reinterpret_cast<const float*>(data), frames);
            const double ticks = flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR
                ? ticksNow() - frames * TICKS_PER_SECOND / rate : static_cast<double>(counter);
            timeline.write(samples.data(), frames, (ticks - origin) * rate / TICKS_PER_SECOND);
            capture->ReleaseBuffer(frames);
        }
    }

    Timeline timeline;
    /** Failed attempts to reopen a lost device; the second, half a second in, is reported. */
    unsigned failures = 0;
    ULONGLONG reopenAt = 0;

private:
    HRESULT find(IMMDevice** device) const {
        if (!mic) return devices->GetDefaultAudioEndpoint(eRender, eConsole, device);
        if (mic->name.empty()) return devices->GetDefaultAudioEndpoint(eCapture, mic->role, device);
        ComPtr<IMMDeviceCollection> inputs;
        UINT count = 0;
        HRESULT hr = devices->EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, &inputs);
        if (FAILED(hr) || FAILED(hr = inputs->GetCount(&count))) return hr;
        for (UINT i = 0; i < count; ++i) {
            ComPtr<IMMDevice> candidate;
            if (SUCCEEDED(inputs->Item(i, &candidate)) && friendlyName(candidate.Get()) == mic->name) return candidate.CopyTo(device);
        }
        return HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
    }

    /** Folds the device's speakers to stereo with the Web Audio weights the renderer path uses. */
    void weigh(DWORD speakers) {
        weights.clear();
        if (deviceChannels == 1) { weights.push_back({ 1.f, 1.f }); return; }
        DWORD remaining = speakers;
        for (unsigned channel = 0; channel < deviceChannels; ++channel) {
            const DWORD speaker = remaining & (~remaining + 1);
            remaining &= remaining - 1;
            const float side = 0.7071f;
            if (speaker == SPEAKER_FRONT_LEFT || (!speaker && channel == 0)) weights.push_back({ 1.f, 0.f });
            else if (speaker == SPEAKER_FRONT_RIGHT || (!speaker && channel == 1)) weights.push_back({ 0.f, 1.f });
            else if (speaker == SPEAKER_FRONT_CENTER) weights.push_back({ side, side });
            else if (speaker == SPEAKER_BACK_LEFT || speaker == SPEAKER_SIDE_LEFT) weights.push_back({ side, 0.f });
            else if (speaker == SPEAKER_BACK_RIGHT || speaker == SPEAKER_SIDE_RIGHT) weights.push_back({ 0.f, side });
            else weights.push_back({ 0.f, 0.f });
        }
    }

    void mapChannels(const float* data, UINT32 frames) {
        for (UINT32 i = 0; i < frames; ++i) {
            float left = 0, right = 0;
            for (unsigned channel = 0; channel < deviceChannels; ++channel) {
                const float value = data[i * deviceChannels + channel];
                left += value * weights[channel].first;
                right += value * weights[channel].second;
            }
            if (channels == 1) samples[i] = (left + right) / 2;
            else { samples[i * 2] = left; samples[i * 2 + 1] = right; }
        }
    }

    IMMDeviceEnumerator* const devices;
    const double rate;
    const unsigned channels;
    const MicChoice* const mic;
    ComPtr<IAudioClient> client;
    ComPtr<IAudioCaptureClient> capture;
    std::wstring openId;
    unsigned deviceChannels = 0;
    std::vector<std::pair<float, float>> weights; // Left and right gain per device channel.
    std::vector<float> samples;
};

int refuse(const char* what, HRESULT hr) {
    fprintf(stderr, "%s 0x%08lx\n", what, static_cast<unsigned long>(hr));
    return 31;
}

} // namespace

/**
 * --audio <parent pid> <sample rate> <channels> <tracks> <system 0|1> <mic: off|default|communications|name:...> <gain>
 * Writes PCM and event messages to standard output and reads "mic <gain>" lines from standard input,
 * until that ends or the parent exits.
 */
int captureAudio(int argc, wchar_t** argv) {
    if (argc != 9) return 30;
    const HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, wcstoul(argv[2], nullptr, 10));
    const double rate = wcstoul(argv[3], nullptr, 10);
    const unsigned channels = wcstoul(argv[4], nullptr, 10);
    const unsigned tracks = wcstoul(argv[5], nullptr, 10);
    const bool wantSystem = wcscmp(argv[6], L"1") == 0;
    const std::wstring micArgument = argv[7];
    if (!parent || rate < 8000 || channels < 1 || channels > 2 || (tracks != 1 && tracks != 3)) return 30;
    MicChoice micChoice;
    if (micArgument == L"communications") micChoice.role = eCommunications;
    else if (micArgument.rfind(L"name:", 0) == 0) micChoice.name = micArgument.substr(5);
    std::atomic<float> gain{ static_cast<float>(_wtof(argv[8])) };

    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) return refuse("com", hr);
    ComPtr<IMMDeviceEnumerator> devices;
    if (FAILED(hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices)))) return refuse("com", hr);
    const auto watcher = Microsoft::WRL::Make<DeviceWatcher>();
    devices->RegisterEndpointNotificationCallback(watcher.Get());

    Source system(devices.Get(), rate, channels, nullptr), mic(devices.Get(), rate, channels, &micChoice);
    const double origin = ticksNow();
    if (wantSystem && FAILED(hr = system.open())) return refuse("system", hr);
    if (micArgument != L"off" && FAILED(hr = mic.open())) return refuse("mic", hr);
    struct Input { Source& source; std::atomic<bool>& changed; const char* name; };
    std::vector<Input> inputs;
    if (wantSystem) inputs.push_back({ system, watcher->outputChanged, "system" });
    if (micArgument != L"off") inputs.push_back({ mic, watcher->inputChanged, "mic" });

    const HANDLE inputEnded = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    std::thread([&gain, inputEnded] {
        char line[64];
        while (fgets(line, sizeof(line), stdin)) {
            float value = 0;
            if (sscanf_s(line, "mic %f", &value) == 1 && value >= 0 && value <= 4) gain = value;
        }
        SetEvent(inputEnded);
    }).detach();

    // Capture must not wait behind a game's threads; the work per wake is well under a millisecond.
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
    const auto blockFrames = static_cast<size_t>(std::lround(rate * BLOCK_SECONDS));
    const size_t blockSamples = blockFrames * channels;
    std::vector<float> systemBlock(blockSamples), micBlock(blockSamples), block(blockSamples * tracks);
    float currentGain = gain;
    int64_t written = 0;
    int code = 0;
    {
        Output output(static_cast<size_t>(2'000'000) * tracks);
        output.event("ready");
        const HANDLE ends[] = { parent, inputEnded };
        while (WaitForMultipleObjects(2, ends, FALSE, 20) == WAIT_TIMEOUT) {
            for (auto& [source, changed, name] : inputs) {
                if (source.isOpen() && FAILED(source.drain(origin))) source.close();
                if (changed.exchange(false) && source.isOpen() && source.moved()) source.close();
                if (source.isOpen() || GetTickCount64() < source.reopenAt) continue;
                if (SUCCEEDED(source.open())) {
                    if (source.failures > 1) output.event(std::string("restored ") + name);
                    source.failures = 0;
                } else {
                    if (++source.failures == 2) output.event(std::string("lost ") + name);
                    source.reopenAt = GetTickCount64() + REOPEN_MS;
                }
            }
            const auto due = static_cast<int64_t>((ticksNow() - origin) / TICKS_PER_SECOND * rate - WAIT_SECONDS * rate);
            int64_t complete = INT64_MAX;
            for (const auto& input : inputs) complete = std::min(complete, std::max(due, input.source.timeline.covered()));
            for (; written + static_cast<int64_t>(blockFrames) <= complete; written += blockFrames) {
                std::fill(systemBlock.begin(), systemBlock.end(), 0.f);
                std::fill(micBlock.begin(), micBlock.end(), 0.f);
                if (wantSystem) system.timeline.read(written, blockFrames, systemBlock.data());
                if (micArgument != L"off") mic.timeline.read(written, blockFrames, micBlock.data());
                // A 10 ms ramp keeps a mute from clicking.
                const float target = gain, ramp = (target - currentGain) / static_cast<float>(rate * 0.01);
                for (size_t frame = 0; frame < blockFrames; ++frame) {
                    if (currentGain != target) {
                        currentGain += ramp;
                        if ((ramp > 0) == (currentGain > target)) currentGain = target;
                    }
                    for (unsigned channel = 0; channel < channels; ++channel) {
                        const size_t i = frame * channels + channel;
                        micBlock[i] *= currentGain;
                        block[i] = systemBlock[i] + micBlock[i];
                    }
                }
                if (tracks == 3) {
                    std::copy(systemBlock.begin(), systemBlock.end(), block.begin() + static_cast<ptrdiff_t>(blockSamples));
                    std::copy(micBlock.begin(), micBlock.end(), block.begin() + static_cast<ptrdiff_t>(blockSamples * 2));
                }
                output.send(Message::Pcm, (origin + written * TICKS_PER_SECOND / rate) / 1e4, block.data(), block.size() * sizeof(float));
            }
            if (output.failed()) {
                if (output.tooSlow()) { fputs("slow\n", stderr); code = 32; }
                break;
            }
        }
        // A reader that stopped reading would hold the writer thread, and this process, forever.
        if (code || output.failed()) { fflush(stderr); TerminateProcess(GetCurrentProcess(), code); }
    }
    for (auto& input : inputs) input.source.close();
    devices->UnregisterEndpointNotificationCallback(watcher.Get());
    // The input thread may still block in fgets; ExitProcess does not wait for it.
    fflush(stderr);
    ExitProcess(code);
}
