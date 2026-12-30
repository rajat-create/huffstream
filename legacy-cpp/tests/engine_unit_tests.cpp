#include "huff_engine.hpp"
#include "scoped_temp_file.hpp"

#include <algorithm>
#include <cassert>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <random>
#include <vector>

namespace {

std::vector<uint8_t> read_all(const std::filesystem::path& p) {
    std::ifstream f(p, std::ios::binary);
    assert(f.good());
    return std::vector<uint8_t>(std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>());
}

void write_all(const std::filesystem::path& p, const std::vector<uint8_t>& data) {
    std::ofstream f(p, std::ios::binary);
    assert(f.good());
    if (!data.empty()) {
        f.write(reinterpret_cast<const char*>(data.data()), static_cast<std::streamsize>(data.size()));
    }
    assert(f.good());
}

void test_roundtrip(const std::filesystem::path& dir,
                    const std::string& label,
                    const std::vector<uint8_t>& payload,
                    huffstream::Mode expected_mode) {
    huffstream::ScopedTempFile in_f(dir, ".in");
    huffstream::ScopedTempFile cmp_f(dir, ".huff");
    huffstream::ScopedTempFile dec_f(dir, ".out");

    write_all(in_f.path(), payload);
    const auto cstats = huffstream::HardenedEngine::compress_file(in_f.path(), cmp_f.path());
    assert(cstats.mode == expected_mode);
    assert(cstats.original_size == payload.size());

    const auto dstats = huffstream::HardenedEngine::decompress_file(cmp_f.path(), dec_f.path());
    assert(dstats.mode == expected_mode);
    assert(dstats.original_size == payload.size());
    assert(dstats.crc32 == cstats.crc32);

    const auto restored = read_all(dec_f.path());
    assert(restored == payload);

    std::cout << "[PASS] " << label << " | mode=" << huffstream::mode_to_string(cstats.mode)
              << " orig=" << cstats.original_size << " out=" << cstats.output_size << "\n";
}

} // namespace

int main() {
    const auto dir = std::filesystem::temp_directory_path() / "huffstream_unit_tmp";
    std::filesystem::create_directories(dir);

    // 1. 0-byte file
    test_roundtrip(dir, "0-byte", {}, huffstream::Mode::RawStore);

    // 2. 1-byte file
    test_roundtrip(dir, "1-byte", {0x5A}, huffstream::Mode::RawStore);

    // 3. 1MB single symbol (RLE fast-path)
    test_roundtrip(dir, "1MB-RLE", std::vector<uint8_t>(1024 * 1024, 'A'), huffstream::Mode::RleFastPath);

    // 4. Random uncompressible binary (Raw Store)
    {
        std::mt19937 rng(123456);
        std::vector<uint8_t> rnd(256 * 1024);
        for (auto& b : rnd) b = static_cast<uint8_t>(rng() & 0xFFU);
        test_roundtrip(dir, "256KB-Random", rnd, huffstream::Mode::RawStore);
    }

    // 5. Skewed i.i.d. symbol distribution without long repeats (Canonical Huffman 0x01)
    {
        std::mt19937 rng(424242);
        std::vector<uint8_t> skewed;
        skewed.reserve(180000);
        for (int i = 0; i < 180000; ++i) {
            const uint32_t r = rng() % 100;
            if (r < 60) skewed.push_back('a');
            else if (r < 85) skewed.push_back('b');
            else if (r < 95) skewed.push_back('c');
            else skewed.push_back('d');
        }
        test_roundtrip(dir, "180KB-IID-Canonical", skewed, huffstream::Mode::CanonicalHuffman);
    }

    // 6. Structured JSON spanning >3x 64KB sliding windows (LZ77 + Canonical Huffman 0x03)
    {
        const std::string line =
            "{\"event\":\"stream_chunk\",\"status\":\"ok\",\"node\":\"huff_arena\",\"bytes\":65536}\n";
        std::vector<uint8_t> json_data;
        json_data.reserve(256 * 1024);
        for (int i = 0; i < 3200; ++i) {
            json_data.insert(json_data.end(), line.begin(), line.end());
        }
        test_roundtrip(dir, "250KB-JSON-LZ77", json_data, huffstream::Mode::Lz77CanonicalHuffman);
    }

    // 7. All 256 symbols with exponential skew + random noise to test 511-node arena + length limiting
    {
        std::vector<uint8_t> deep;
        for (int s = 0; s < 256; ++s) {
            int reps = (s < 20) ? (1 << (20 - s)) / 16 + 1 : 1;
            for (int r = 0; r < reps; ++r) {
                deep.push_back(static_cast<uint8_t>(s));
            }
        }
        // Shuffle deterministically so order-0 Huffman (0x01) handles 256 symbols cleanly
        std::mt19937 rng(777);
        std::shuffle(deep.begin(), deep.end(), rng);
        test_roundtrip(dir, "All-256-Arena", deep, huffstream::Mode::CanonicalHuffman);
    }

    std::filesystem::remove_all(dir);
    std::cout << "All C++ unit tests passed!\n";
    return 0;
}
