#pragma once

#include <array>
#include <cstdio>
#include <filesystem>
#include <random>
#include <stdexcept>
#include <string>
#include <system_error>

namespace huffstream {

inline std::string generate_uuid_v4() {
    thread_local std::mt19937_64 rng([]() {
        std::random_device rd;
        std::seed_seq seq{rd(), rd(), rd(), rd()};
        return std::mt19937_64(seq);
    }());

    const uint64_t a = rng();
    const uint64_t b = rng();

    // RFC 4122 v4 variant & version bits
    const uint32_t p1 = static_cast<uint32_t>(a >> 32);
    const uint16_t p2 = static_cast<uint16_t>((a >> 16) & 0xFFFFU);
    const uint16_t p3 = static_cast<uint16_t>((a & 0x0FFFU) | 0x4000U);
    const uint16_t p4 = static_cast<uint16_t>(((b >> 48) & 0x3FFFU) | 0x8000U);
    const uint64_t p5 = b & 0x0000FFFFFFFFFFFFULL;

    char buf[40];
    std::snprintf(buf, sizeof(buf), "%08x-%04x-%04x-%04x-%012llx",
                  p1, p2, p3, p4, static_cast<unsigned long long>(p5));
    return std::string(buf);
}

class ScopedTempFile {
public:
    explicit ScopedTempFile(const std::filesystem::path& dir, const std::string& suffix = ".tmp")
        : path_(dir / ("huffstream-" + generate_uuid_v4() + suffix)), active_(true) {
        std::filesystem::create_directories(dir);
    }

    ~ScopedTempFile() noexcept {
        cleanup_now();
    }

    ScopedTempFile(const ScopedTempFile&) = delete;
    ScopedTempFile& operator=(const ScopedTempFile&) = delete;

    ScopedTempFile(ScopedTempFile&& other) noexcept
        : path_(std::move(other.path_)),
          write_fp_(other.write_fp_),
          active_(other.active_) {
        other.write_fp_ = nullptr;
        other.active_ = false;
    }

    ScopedTempFile& operator=(ScopedTempFile&& other) noexcept {
        if (this != &other) {
            cleanup_now();
            path_ = std::move(other.path_);
            write_fp_ = other.write_fp_;
            active_ = other.active_;
            other.write_fp_ = nullptr;
            other.active_ = false;
        }
        return *this;
    }

    void open_for_write() {
        if (write_fp_) return;
#ifdef _WIN32
        write_fp_ = _wfopen(path_.c_str(), L"wb");
#else
        write_fp_ = std::fopen(path_.c_str(), "wb");
#endif
        if (!write_fp_) {
            throw std::runtime_error("Failed to open temp file for writing: " + path_.string());
        }
    }

    void write_chunk(const char* data, size_t len) {
        if (!write_fp_) {
            open_for_write();
        }
        if (len == 0) return;
        if (std::fwrite(data, 1, len, write_fp_) != len) {
            throw std::runtime_error("Failed to write chunk to temp file: " + path_.string());
        }
    }

    void close_writer() {
        if (write_fp_) {
            if (std::fclose(write_fp_) != 0) {
                write_fp_ = nullptr;
                throw std::runtime_error("Failed to close temp file: " + path_.string());
            }
            write_fp_ = nullptr;
        }
    }

    void cleanup_now() noexcept {
        if (write_fp_) {
            std::fclose(write_fp_);
            write_fp_ = nullptr;
        }
        if (active_) {
            std::error_code ec;
            std::filesystem::remove(path_, ec);
            active_ = false;
        }
    }

    const std::filesystem::path& path() const noexcept { return path_; }

private:
    std::filesystem::path path_;
    std::FILE* write_fp_ = nullptr;
    bool active_ = false;
};

} // namespace huffstream
