#ifdef _WIN32
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#endif

#include "huff_engine.hpp"
#include "scoped_temp_file.hpp"

#define CPPHTTPLIB_THREAD_POOL_COUNT 16
#include "httplib.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cctype>
#include <cstdio>
#include <filesystem>
#include <iostream>
#include <memory>
#include <mutex>
#include <string>

namespace {

std::string json_escape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (char ch : s) {
        switch (ch) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (static_cast<unsigned char>(ch) < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned char>(ch));
                    out += buf;
                } else {
                    out += ch;
                }
        }
    }
    return out;
}

std::string sanitize_filename(const std::string& raw, const std::string& fallback) {
    if (raw.empty()) return fallback;
    std::filesystem::path p(raw);
    std::string base = p.filename().string();
    std::string clean;
    clean.reserve(base.size());
    for (unsigned char c : base) {
        if (std::isalnum(c) || c == '.' || c == '-' || c == '_') {
            clean.push_back(static_cast<char>(c));
        } else {
            clean.push_back('_');
        }
    }
    return clean.empty() ? fallback : clean;
}

std::string format_double(double val, const char* fmt) {
    char buf[64];
    std::snprintf(buf, sizeof(buf), fmt, val);
    return std::string(buf);
}

std::string format_hex32(uint32_t val) {
    char buf[16];
    std::snprintf(buf, sizeof(buf), "0x%08X", val);
    return std::string(buf);
}

struct StreamedUpload {
    huffstream::ScopedTempFile temp_file;
    std::string filename;
    uint64_t bytes_received = 0;
    bool received_file = false;
};

StreamedUpload receive_streamed_upload(const httplib::Request& req,
                                       const httplib::ContentReader& content_reader,
                                       const std::filesystem::path& temp_dir,
                                       const std::string& default_name) {
    StreamedUpload result{huffstream::ScopedTempFile(temp_dir, ".upload"), default_name, 0, false};

    if (req.is_multipart_form_data()) {
        bool capturing_file = false;
        bool captured_once = false;

        const bool ok = content_reader(
            [&](const httplib::FormData& part) -> bool {
                // Capture the first file part (or field named "file")
                if (!captured_once && (!part.filename.empty() || part.name == "file")) {
                    capturing_file = true;
                    captured_once = true;
                    result.received_file = true;
                    result.filename = sanitize_filename(part.filename, default_name);
                    result.temp_file.open_for_write();
                } else {
                    capturing_file = false;
                }
                return true;
            },
            [&](const char* data, size_t data_length) -> bool {
                if (capturing_file && data_length > 0) {
                    result.temp_file.write_chunk(data, data_length);
                    result.bytes_received += data_length;
                }
                return true;
            });

        if (!ok) {
            throw std::runtime_error("Failed while streaming multipart upload");
        }
        if (!result.received_file) {
            throw std::runtime_error("No file part found in multipart/form-data request");
        }
    } else {
        result.temp_file.open_for_write();
        result.received_file = true;
        const bool ok = content_reader([&](const char* data, size_t data_length) -> bool {
            if (data_length > 0) {
                result.temp_file.write_chunk(data, data_length);
                result.bytes_received += data_length;
            }
            return true;
        });
        if (!ok) {
            throw std::runtime_error("Failed while streaming raw request body");
        }
    }

    result.temp_file.close_writer();
    return result;
}

void attach_disk_stream_provider(httplib::Response& res,
                                 std::shared_ptr<huffstream::ScopedTempFile> out_tmp,
                                 uint64_t output_size) {
    if (output_size == 0) {
        res.set_content("", 0, "application/octet-stream");
        out_tmp->cleanup_now();
        return;
    }

    struct ReaderState {
        std::shared_ptr<huffstream::ScopedTempFile> file;
        std::FILE* fp = nullptr;
        uint64_t current_pos = 0;
        std::mutex mu;

        ~ReaderState() {
            if (fp) {
                std::fclose(fp);
                fp = nullptr;
            }
        }
    };

    auto state = std::make_shared<ReaderState>();
    state->file = std::move(out_tmp);
#ifdef _WIN32
    state->fp = _wfopen(state->file->path().c_str(), L"rb");
#else
    state->fp = std::fopen(state->file->path().c_str(), "rb");
#endif
    if (!state->fp) {
        throw std::runtime_error("Failed to open output file for streaming response");
    }

    res.set_content_provider(
        static_cast<size_t>(output_size),
        "application/octet-stream",
        [state](size_t offset, size_t length, httplib::DataSink& sink) -> bool {
            std::lock_guard<std::mutex> lock(state->mu);
            if (!state->fp) return false;

            if (state->current_pos != offset) {
#ifdef _WIN32
                if (_fseeki64(state->fp, static_cast<__int64>(offset), SEEK_SET) != 0) {
                    return false;
                }
#else
                if (std::fseek(state->fp, static_cast<long>(offset), SEEK_SET) != 0) {
                    return false;
                }
#endif
                state->current_pos = offset;
            }

            std::array<char, huffstream::kChunkSize> buf{};
            size_t remaining = length;
            while (remaining > 0) {
                const size_t to_read = (std::min)(buf.size(), remaining);
                const size_t n = std::fread(buf.data(), 1, to_read, state->fp);
                if (n == 0) {
                    return false;
                }
                if (!sink.write(buf.data(), n)) {
                    return false;
                }
                state->current_pos += n;
                remaining -= n;
            }
            return true;
        },
        [state](bool /*success*/) {
            std::lock_guard<std::mutex> lock(state->mu);
            if (state->fp) {
                std::fclose(state->fp);
                state->fp = nullptr;
            }
            if (state->file) {
                state->file->cleanup_now();
            }
        });
}

constexpr const char* kExposedHeaders =
    "X-Huff-Mode, X-Huff-Mode-Code, X-Original-Size, X-Compressed-Size, "
    "X-Output-Size, X-Compression-Ratio, X-Unique-Symbols, X-CRC32, X-Elapsed-Ms, "
    "Content-Disposition";

} // namespace

int main(int argc, char** argv) {
    std::string host = "127.0.0.1";
    int port = 8080;
    std::filesystem::path web_dir = std::filesystem::current_path() / "web";
    std::filesystem::path temp_dir = std::filesystem::temp_directory_path() / "huffstream_tmp";

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--host" && i + 1 < argc) {
            host = argv[++i];
        } else if (arg == "--port" && i + 1 < argc) {
            port = std::stoi(argv[++i]);
        } else if (arg == "--web-dir" && i + 1 < argc) {
            web_dir = argv[++i];
        } else if (arg == "--temp-dir" && i + 1 < argc) {
            temp_dir = argv[++i];
        }
    }

    std::filesystem::create_directories(temp_dir);

    httplib::Server svr;
    svr.set_payload_max_length(1024ULL * 1024ULL * 1024ULL); // 1 GB streaming limit
    svr.set_read_timeout(120, 0);
    svr.set_write_timeout(120, 0);

    if (std::filesystem::exists(web_dir)) {
        svr.set_mount_point("/", web_dir.string());
    }

    svr.Get("/api/health", [](const httplib::Request&, httplib::Response& res) {
        res.set_content("{\"status\":\"ok\",\"engine\":\"huffstream-cpp17\"}", "application/json");
    });

    svr.Post("/api/compress", [temp_dir](const httplib::Request& req,
                                         httplib::Response& res,
                                         const httplib::ContentReader& content_reader) {
        try {
            StreamedUpload upload = receive_streamed_upload(req, content_reader, temp_dir, "payload.bin");
            auto out_tmp = std::make_shared<huffstream::ScopedTempFile>(temp_dir, ".huff");

            const huffstream::CompressionStats stats =
                huffstream::HardenedEngine::compress_file(upload.temp_file.path(), out_tmp->path());

            // Immediately delete input temp file now that compression is complete
            upload.temp_file.cleanup_now();

            const std::string out_name = upload.filename + ".huff";
            res.set_header("X-Huff-Mode", huffstream::mode_to_string(stats.mode));
            res.set_header("X-Huff-Mode-Code", std::to_string(static_cast<int>(stats.mode)));
            res.set_header("X-Original-Size", std::to_string(stats.original_size));
            res.set_header("X-Compressed-Size", std::to_string(stats.output_size));
            res.set_header("X-Output-Size", std::to_string(stats.output_size));
            res.set_header("X-Compression-Ratio", format_double(stats.compression_ratio_percent(), "%.2f"));
            res.set_header("X-Unique-Symbols", std::to_string(stats.unique_symbols));
            res.set_header("X-CRC32", format_hex32(stats.crc32));
            res.set_header("X-Elapsed-Ms", format_double(stats.elapsed_ms, "%.3f"));
            res.set_header("Access-Control-Expose-Headers", kExposedHeaders);
            res.set_header("Content-Disposition", "attachment; filename=\"" + out_name + "\"");

            attach_disk_stream_provider(res, std::move(out_tmp), stats.output_size);
        } catch (const std::exception& ex) {
            res.status = 400;
            res.set_content("{\"error\":\"" + json_escape(ex.what()) + "\"}", "application/json");
        }
    });

    svr.Post("/api/decompress", [temp_dir](const httplib::Request& req,
                                           httplib::Response& res,
                                           const httplib::ContentReader& content_reader) {
        try {
            StreamedUpload upload = receive_streamed_upload(req, content_reader, temp_dir, "payload.huff");
            auto out_tmp = std::make_shared<huffstream::ScopedTempFile>(temp_dir, ".dec");

            const huffstream::DecompressionStats stats =
                huffstream::HardenedEngine::decompress_file(upload.temp_file.path(), out_tmp->path());

            upload.temp_file.cleanup_now();

            std::string out_name = upload.filename;
            const std::string suffix = ".huff";
            if (out_name.size() > suffix.size() &&
                out_name.compare(out_name.size() - suffix.size(), suffix.size(), suffix) == 0) {
                out_name.erase(out_name.size() - suffix.size());
            } else {
                out_name = "restored_" + out_name;
            }

            double ratio = 0.0;
            if (stats.original_size > 0) {
                ratio = (1.0 - static_cast<double>(stats.compressed_size) /
                                   static_cast<double>(stats.original_size)) *
                        100.0;
            }

            res.set_header("X-Huff-Mode", huffstream::mode_to_string(stats.mode));
            res.set_header("X-Huff-Mode-Code", std::to_string(static_cast<int>(stats.mode)));
            res.set_header("X-Original-Size", std::to_string(stats.original_size));
            res.set_header("X-Compressed-Size", std::to_string(stats.compressed_size));
            res.set_header("X-Output-Size", std::to_string(stats.original_size));
            res.set_header("X-Compression-Ratio", format_double(ratio, "%.2f"));
            res.set_header("X-CRC32", format_hex32(stats.crc32));
            res.set_header("X-Elapsed-Ms", format_double(stats.elapsed_ms, "%.3f"));
            res.set_header("Access-Control-Expose-Headers", kExposedHeaders);
            res.set_header("Content-Disposition", "attachment; filename=\"" + out_name + "\"");

            attach_disk_stream_provider(res, std::move(out_tmp), stats.original_size);
        } catch (const std::exception& ex) {
            res.status = 400;
            res.set_content("{\"error\":\"" + json_escape(ex.what()) + "\"}", "application/json");
        }
    });

    std::cout << "HuffStream server listening on http://" << host << ":" << port
              << " (web_dir=" << web_dir.string() << ", temp_dir=" << temp_dir.string() << ")"
              << std::endl;

    if (!svr.listen(host, port)) {
        std::cerr << "Failed to bind server on " << host << ":" << port << std::endl;
        return 1;
    }
    return 0;
}
