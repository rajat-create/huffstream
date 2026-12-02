#pragma once

#include <array>
#include <cstdint>
#include <filesystem>
#include <string>

namespace huffstream {

enum class Mode : uint8_t {
    RawStore = 0x00,
    CanonicalHuffman = 0x01,
    RleFastPath = 0x02,
    Lz77CanonicalHuffman = 0x03,
};

constexpr size_t kChunkSize = 65536; // 64KB streaming I/O chunks
constexpr uint8_t kMaxCodeBits = 32;
constexpr uint8_t kFormatVersion = 0x01;
constexpr size_t kHeaderSize = 18; // magic(4) + ver(1) + mode(1) + orig_size(8) + crc32(4)

struct CompressionStats {
    Mode mode = Mode::RawStore;
    uint64_t original_size = 0;
    uint64_t output_size = 0;
    uint32_t unique_symbols = 0;
    uint32_t crc32 = 0;
    double elapsed_ms = 0.0;

    double compression_ratio_percent() const noexcept {
        if (original_size == 0) return 0.0;
        double saved = static_cast<double>(original_size) - static_cast<double>(output_size);
        return (saved / static_cast<double>(original_size)) * 100.0;
    }
};

struct DecompressionStats {
    Mode mode = Mode::RawStore;
    uint64_t compressed_size = 0;
    uint64_t original_size = 0;
    uint32_t crc32 = 0;
    double elapsed_ms = 0.0;
};

const char* mode_to_string(Mode mode) noexcept;
uint32_t compute_crc32_update(uint32_t crc, const uint8_t* data, size_t len) noexcept;

class HardenedEngine {
public:
    static CompressionStats compress_file(const std::filesystem::path& input_path,
                                          const std::filesystem::path& output_path);

    static DecompressionStats decompress_file(const std::filesystem::path& input_path,
                                              const std::filesystem::path& output_path);
};

} // namespace huffstream
