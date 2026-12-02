#include "huff_engine.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <queue>
#include <stdexcept>
#include <system_error>
#include <vector>

namespace huffstream {
namespace {

constexpr char kMagic[4] = {'H', 'U', 'F', 'F'};
constexpr size_t kLzSymAlphabet = 284;   // 0..255 literals + 256..283 match lengths (3..258)
constexpr size_t kLzDistAlphabet = 32;   // 0..31 distances (1..65536)
constexpr size_t kLzMinEnableSize = 32;  // Skip LZ77 overhead on tiny inputs

constexpr std::array<uint32_t, 256> make_crc32_table() noexcept {
    std::array<uint32_t, 256> table{};
    for (uint32_t i = 0; i < 256; ++i) {
        uint32_t c = i;
        for (int k = 0; k < 8; ++k) {
            c = (c & 1U) ? (0xEDB88320U ^ (c >> 1U)) : (c >> 1U);
        }
        table[i] = c;
    }
    return table;
}

constexpr std::array<uint32_t, 256> kCrc32Table = make_crc32_table();

// DEFLATE-style length bases/extra bits for codes 256..283 (lengths 3..258)
constexpr std::array<uint16_t, 28> kLenBase = {
    3, 4, 5, 6, 7, 8, 9, 10,
    11, 13, 15, 17,
    19, 23, 27, 31,
    35, 43, 51, 59,
    67, 83, 99, 115,
    131, 163, 195, 227
};

constexpr std::array<uint8_t, 28> kLenExtraBits = {
    0, 0, 0, 0, 0, 0, 0, 0,
    1, 1, 1, 1,
    2, 2, 2, 2,
    3, 3, 3, 3,
    4, 4, 4, 4,
    5, 5, 5, 5
};

// Distance bases/extra bits for codes 0..31 (distances 1..65536)
constexpr std::array<uint32_t, 32> kDistBase = {
    1, 2, 3, 4,
    5, 7, 9, 13,
    17, 25, 33, 49,
    65, 97, 129, 193,
    257, 385, 513, 769,
    1025, 1537, 2049, 3073,
    4097, 6145, 8193, 12289,
    16385, 24577, 32769, 49153
};

constexpr std::array<uint8_t, 32> kDistExtraBits = {
    0, 0, 0, 0,
    1, 1, 2, 2,
    3, 3, 4, 4,
    5, 5, 6, 6,
    7, 7, 8, 8,
    9, 9, 10, 10,
    11, 11, 12, 12,
    13, 13, 14, 14
};

inline void encode_length(uint16_t length, uint16_t& sym, uint32_t& extra_val, uint8_t& extra_bits) noexcept {
    // length is in [3, 258]
    for (size_t i = kLenBase.size(); i > 0; --i) {
        const size_t idx = i - 1;
        if (length >= kLenBase[idx]) {
            sym = static_cast<uint16_t>(256 + idx);
            extra_val = static_cast<uint32_t>(length - kLenBase[idx]);
            extra_bits = kLenExtraBits[idx];
            return;
        }
    }
    sym = 256;
    extra_val = 0;
    extra_bits = 0;
}

inline void encode_distance(uint16_t dist, uint16_t& sym, uint32_t& extra_val, uint8_t& extra_bits) noexcept {
    // dist is in [1, 65535]
    for (size_t i = kDistBase.size(); i > 0; --i) {
        const size_t idx = i - 1;
        if (dist >= kDistBase[idx]) {
            sym = static_cast<uint16_t>(idx);
            extra_val = static_cast<uint32_t>(dist - kDistBase[idx]);
            extra_bits = kDistExtraBits[idx];
            return;
        }
    }
    sym = 0;
    extra_val = 0;
    extra_bits = 0;
}

class ScopedFile {
public:
    ScopedFile(const std::filesystem::path& path, const char* mode) {
#ifdef _WIN32
        std::wstring wmode;
        for (const char* p = mode; *p; ++p) {
            wmode.push_back(static_cast<wchar_t>(*p));
        }
        fp_ = _wfopen(path.c_str(), wmode.c_str());
#else
        fp_ = std::fopen(path.c_str(), mode);
#endif
        if (!fp_) {
            throw std::runtime_error("Failed to open file: " + path.string());
        }
    }

    ~ScopedFile() {
        if (fp_) {
            std::fclose(fp_);
        }
    }

    ScopedFile(const ScopedFile&) = delete;
    ScopedFile& operator=(const ScopedFile&) = delete;

    std::FILE* get() const noexcept { return fp_; }

    void write_exact(const void* data, size_t size) {
        if (size == 0) return;
        if (std::fwrite(data, 1, size, fp_) != size) {
            throw std::runtime_error("Failed writing to output file");
        }
    }

    size_t read_some(void* data, size_t size) {
        size_t n = std::fread(data, 1, size, fp_);
        if (n < size && std::ferror(fp_)) {
            throw std::runtime_error("Failed reading from input file");
        }
        return n;
    }

    void read_exact(void* data, size_t size) {
        if (size == 0) return;
        size_t n = std::fread(data, 1, size, fp_);
        if (n != size) {
            throw std::runtime_error("Unexpected EOF while reading file");
        }
    }

    void rewind_to_start() {
        if (std::fseek(fp_, 0, SEEK_SET) != 0) {
            throw std::runtime_error("Failed to rewind input file");
        }
    }

    void flush_file() {
        if (std::fflush(fp_) != 0) {
            throw std::runtime_error("Failed to flush file");
        }
    }

    uint64_t file_size() {
#ifdef _WIN32
        if (_fseeki64(fp_, 0, SEEK_END) != 0) {
            throw std::runtime_error("Failed to seek end of file");
        }
        __int64 pos = _ftelli64(fp_);
        if (pos < 0 || _fseeki64(fp_, 0, SEEK_SET) != 0) {
            throw std::runtime_error("Failed to query file size");
        }
        return static_cast<uint64_t>(pos);
#else
        if (std::fseek(fp_, 0, SEEK_END) != 0) {
            throw std::runtime_error("Failed to seek end of file");
        }
        long pos = std::ftell(fp_);
        if (pos < 0 || std::fseek(fp_, 0, SEEK_SET) != 0) {
            throw std::runtime_error("Failed to query file size");
        }
        return static_cast<uint64_t>(pos);
#endif
    }

private:
    std::FILE* fp_ = nullptr;
};

struct TempPathGuard {
    std::filesystem::path path;
    explicit TempPathGuard(std::filesystem::path p) : path(std::move(p)) {}
    ~TempPathGuard() noexcept {
        std::error_code ec;
        std::filesystem::remove(path, ec);
    }
    TempPathGuard(const TempPathGuard&) = delete;
    TempPathGuard& operator=(const TempPathGuard&) = delete;
};

inline void write_u64_le(uint8_t* dst, uint64_t val) noexcept {
    for (int i = 0; i < 8; ++i) {
        dst[i] = static_cast<uint8_t>((val >> (8 * i)) & 0xFFU);
    }
}

inline void write_u32_le(uint8_t* dst, uint32_t val) noexcept {
    for (int i = 0; i < 4; ++i) {
        dst[i] = static_cast<uint8_t>((val >> (8 * i)) & 0xFFU);
    }
}

inline uint64_t read_u64_le(const uint8_t* src) noexcept {
    uint64_t val = 0;
    for (int i = 0; i < 8; ++i) {
        val |= static_cast<uint64_t>(src[i]) << (8 * i);
    }
    return val;
}

inline uint32_t read_u32_le(const uint8_t* src) noexcept {
    uint32_t val = 0;
    for (int i = 0; i < 4; ++i) {
        val |= static_cast<uint32_t>(src[i]) << (8 * i);
    }
    return val;
}

// 64-bit register MSB-first BitWriter backed by a 64KB chunk buffer.
class BitWriter {
public:
    explicit BitWriter(ScopedFile& file) : file_(file) {}

    void write_bits(uint32_t code, uint8_t len) {
        if (len == 0) return;
        // Invariant at entry: 0 <= bit_count_ <= 7 and 1 <= len <= 32,
        // so bit_count_ + len <= 39 < 64.
        const uint64_t mask = (len == 32) ? 0xFFFFFFFFULL : ((1ULL << len) - 1ULL);
        const uint64_t masked = static_cast<uint64_t>(code) & mask;
        bit_buf_ |= masked << (64 - bit_count_ - len);
        bit_count_ += len;

        while (bit_count_ >= 8) {
            emit_byte(static_cast<uint8_t>(bit_buf_ >> 56));
            bit_buf_ <<= 8;
            bit_count_ -= 8;
        }
    }

    void flush() {
        while (bit_count_ >= 8) {
            emit_byte(static_cast<uint8_t>(bit_buf_ >> 56));
            bit_buf_ <<= 8;
            bit_count_ -= 8;
        }
        if (bit_count_ > 0) {
            emit_byte(static_cast<uint8_t>(bit_buf_ >> 56));
            bit_buf_ = 0;
            bit_count_ = 0;
        }
        flush_bytes();
    }

    uint64_t bytes_written() const noexcept { return bytes_written_; }

private:
    void emit_byte(uint8_t b) {
        out_buf_[out_pos_++] = b;
        ++bytes_written_;
        if (out_pos_ == out_buf_.size()) {
            flush_bytes();
        }
    }

    void flush_bytes() {
        if (out_pos_ > 0) {
            file_.write_exact(out_buf_.data(), out_pos_);
            out_pos_ = 0;
        }
    }

    ScopedFile& file_;
    std::array<uint8_t, kChunkSize> out_buf_{};
    size_t out_pos_ = 0;
    uint64_t bit_buf_ = 0;
    int bit_count_ = 0;
    uint64_t bytes_written_ = 0;
};

// 64-bit register MSB-first BitReader backed by a 64KB chunk buffer.
class BitReader {
public:
    explicit BitReader(ScopedFile& file) : file_(file) {}

    bool read_bit(uint64_t& out_bit) {
        if (bit_count_ == 0) {
            refill();
            if (bit_count_ == 0) {
                return false;
            }
        }
        out_bit = (bit_buf_ >> 63);
        bit_buf_ <<= 1;
        --bit_count_;
        return true;
    }

    bool read_bits(uint8_t nbits, uint32_t& out_val) {
        if (nbits == 0) {
            out_val = 0;
            return true;
        }
        if (bit_count_ < nbits) {
            refill();
            if (bit_count_ < nbits) {
                return false;
            }
        }
        out_val = static_cast<uint32_t>(bit_buf_ >> (64 - nbits));
        bit_buf_ <<= nbits;
        bit_count_ -= nbits;
        return true;
    }

    void refill_for_symbol() {
        if (bit_count_ <= 32) {
            refill();
        }
    }

private:
    void refill() {
        while (bit_count_ <= 56) {
            if (in_pos_ == in_len_) {
                in_len_ = file_.read_some(in_buf_.data(), in_buf_.size());
                in_pos_ = 0;
                if (in_len_ == 0) {
                    break;
                }
            }
            const uint8_t b = in_buf_[in_pos_++];
            bit_buf_ |= static_cast<uint64_t>(b) << (56 - bit_count_);
            bit_count_ += 8;
        }
    }

    ScopedFile& file_;
    std::array<uint8_t, kChunkSize> in_buf_{};
    size_t in_pos_ = 0;
    size_t in_len_ = 0;
    uint64_t bit_buf_ = 0;
    int bit_count_ = 0;
};

struct ArenaNode {
    uint64_t freq = 0;
    int16_t left = -1;
    int16_t right = -1;
    uint16_t min_symbol = 0;
    uint16_t symbol = 0;
    bool is_leaf = false;
};

template <size_t ArenaSize>
struct NodeGreater {
    const std::array<ArenaNode, ArenaSize>& arena;
    bool operator()(int16_t a, int16_t b) const noexcept {
        if (arena[a].freq != arena[b].freq) {
            return arena[a].freq > arena[b].freq;
        }
        if (arena[a].min_symbol != arena[b].min_symbol) {
            return arena[a].min_symbol > arena[b].min_symbol;
        }
        return a > b;
    }
};

// Build canonical code lengths using a contiguous (2*N - 1)-node arena + deterministic heap.
template <size_t AlphabetSize>
void compute_code_lengths(const std::array<uint64_t, AlphabetSize>& freq,
                          std::array<uint8_t, AlphabetSize>& out_lengths) {
    constexpr size_t kArenaSize = 2 * AlphabetSize - 1;
    out_lengths.fill(0);

    std::array<ArenaNode, kArenaSize> arena{};
    uint16_t node_count = 0;

    std::vector<int16_t> initial_nodes;
    initial_nodes.reserve(AlphabetSize);

    for (uint16_t s = 0; s < AlphabetSize; ++s) {
        if (freq[s] > 0) {
            const int16_t idx = static_cast<int16_t>(node_count++);
            arena[idx] = ArenaNode{
                freq[s],
                -1,
                -1,
                s,
                s,
                true,
            };
            initial_nodes.push_back(idx);
        }
    }

    if (initial_nodes.size() <= 1) {
        if (initial_nodes.size() == 1) {
            out_lengths[arena[initial_nodes[0]].symbol] = 1;
        }
        return;
    }

    NodeGreater<kArenaSize> cmp{arena};
    std::priority_queue<int16_t, std::vector<int16_t>, NodeGreater<kArenaSize>> heap(
        cmp, std::move(initial_nodes));

    while (heap.size() > 1) {
        const int16_t left = heap.top();
        heap.pop();
        const int16_t right = heap.top();
        heap.pop();

        const int16_t parent = static_cast<int16_t>(node_count++);
        arena[parent] = ArenaNode{
            arena[left].freq + arena[right].freq,
            left,
            right,
            std::min(arena[left].min_symbol, arena[right].min_symbol),
            0,
            false,
        };
        heap.push(parent);
    }

    const int16_t root = heap.top();

    // Iterative traversal in contiguous arena (no recursion)
    std::array<std::pair<int16_t, uint16_t>, kArenaSize> stack{};
    size_t sp = 0;
    stack[sp++] = {root, 0};

    std::array<uint16_t, AlphabetSize> raw_depths{};
    uint16_t max_depth = 0;

    while (sp > 0) {
        auto [idx, depth] = stack[--sp];
        const ArenaNode& node = arena[idx];
        if (node.is_leaf) {
            raw_depths[node.symbol] = depth;
            if (depth > max_depth) {
                max_depth = depth;
            }
        } else {
            if (node.right >= 0) {
                stack[sp++] = {node.right, static_cast<uint16_t>(depth + 1)};
            }
            if (node.left >= 0) {
                stack[sp++] = {node.left, static_cast<uint16_t>(depth + 1)};
            }
        }
    }

    if (max_depth <= kMaxCodeBits) {
        for (size_t s = 0; s < AlphabetSize; ++s) {
            out_lengths[s] = static_cast<uint8_t>(raw_depths[s]);
        }
        return;
    }

    // Length-limiting via Kraft inequality redistribution if tree depth > 32
    std::array<uint32_t, kMaxCodeBits + 1> bl_count{};
    std::vector<uint16_t> active_symbols;
    active_symbols.reserve(AlphabetSize);

    for (size_t s = 0; s < AlphabetSize; ++s) {
        if (freq[s] > 0) {
            const uint8_t clamped = static_cast<uint8_t>(std::min<uint16_t>(raw_depths[s], kMaxCodeBits));
            ++bl_count[clamped];
            active_symbols.push_back(static_cast<uint16_t>(s));
        }
    }

    const uint64_t kraft_target = (1ULL << kMaxCodeBits);
    uint64_t kraft = 0;
    for (uint8_t l = 1; l <= kMaxCodeBits; ++l) {
        kraft += static_cast<uint64_t>(bl_count[l]) * (1ULL << (kMaxCodeBits - l));
    }

    while (kraft > kraft_target) {
        uint8_t l = kMaxCodeBits - 1;
        while (l >= 1 && bl_count[l] == 0) {
            --l;
        }
        --bl_count[l];
        ++bl_count[l + 1];
        kraft -= (1ULL << (kMaxCodeBits - l - 1));
    }

    for (uint8_t l = kMaxCodeBits; l >= 2; --l) {
        const uint64_t gain = (1ULL << (kMaxCodeBits - l));
        while (bl_count[l] > 0 && kraft + gain <= kraft_target) {
            --bl_count[l];
            ++bl_count[l - 1];
            kraft += gain;
        }
    }

    std::sort(active_symbols.begin(), active_symbols.end(), [&](uint16_t a, uint16_t b) {
        if (freq[a] != freq[b]) return freq[a] > freq[b];
        return a < b;
    });

    size_t sym_idx = 0;
    for (uint8_t l = 1; l <= kMaxCodeBits; ++l) {
        for (uint32_t c = 0; c < bl_count[l]; ++c) {
            out_lengths[active_symbols[sym_idx++]] = l;
        }
    }
}

template <size_t AlphabetSize>
void build_canonical_codes(const std::array<uint8_t, AlphabetSize>& code_lengths,
                           std::array<uint32_t, AlphabetSize>& out_codes) {
    out_codes.fill(0);
    std::array<uint32_t, kMaxCodeBits + 1> bl_count{};
    for (size_t s = 0; s < AlphabetSize; ++s) {
        if (code_lengths[s] > 0) {
            ++bl_count[code_lengths[s]];
        }
    }

    std::array<uint64_t, kMaxCodeBits + 1> next_code{};
    uint64_t code = 0;
    for (uint8_t bits = 1; bits <= kMaxCodeBits; ++bits) {
        code = (code + bl_count[bits - 1]) << 1;
        next_code[bits] = code;
    }

    for (size_t s = 0; s < AlphabetSize; ++s) {
        const uint8_t len = code_lengths[s];
        if (len > 0) {
            out_codes[s] = static_cast<uint32_t>(next_code[len]++);
        }
    }
}

template <size_t AlphabetSize>
struct CanonicalDecoderTables {
    std::array<uint64_t, kMaxCodeBits + 1> first_code{};
    std::array<uint32_t, kMaxCodeBits + 1> count{};
    std::array<uint16_t, kMaxCodeBits + 1> symbol_offset{};
    std::array<uint16_t, AlphabetSize> sorted_symbols{};
    bool empty = true;
};

template <size_t AlphabetSize>
CanonicalDecoderTables<AlphabetSize> build_decoder_tables(
    const std::array<uint8_t, AlphabetSize>& code_lengths,
    bool allow_empty = false) {
    CanonicalDecoderTables<AlphabetSize> tbl;
    uint64_t kraft = 0;
    uint16_t total_symbols = 0;

    for (size_t s = 0; s < AlphabetSize; ++s) {
        const uint8_t len = code_lengths[s];
        if (len > kMaxCodeBits) {
            throw std::runtime_error("Corrupt canonical codebook: code length exceeds 32 bits");
        }
        if (len > 0) {
            ++tbl.count[len];
            ++total_symbols;
            kraft += (1ULL << (kMaxCodeBits - len));
        }
    }

    if (total_symbols == 0) {
        if (allow_empty) {
            tbl.empty = true;
            return tbl;
        }
        throw std::runtime_error("Corrupt canonical codebook: empty symbol table");
    }

    if (kraft > (1ULL << kMaxCodeBits)) {
        throw std::runtime_error("Corrupt canonical codebook: invalid Kraft sum");
    }

    tbl.empty = false;
    uint64_t code = 0;
    uint16_t offset = 0;
    for (uint8_t len = 1; len <= kMaxCodeBits; ++len) {
        code = (code + tbl.count[len - 1]) << 1;
        tbl.first_code[len] = code;
        tbl.symbol_offset[len] = offset;
        offset = static_cast<uint16_t>(offset + tbl.count[len]);
    }

    std::array<uint16_t, kMaxCodeBits + 1> write_pos = tbl.symbol_offset;
    for (size_t s = 0; s < AlphabetSize; ++s) {
        const uint8_t len = code_lengths[s];
        if (len > 0) {
            tbl.sorted_symbols[write_pos[len]++] = static_cast<uint16_t>(s);
        }
    }

    return tbl;
}

template <size_t AlphabetSize>
bool decode_canonical_symbol(BitReader& reader,
                             const CanonicalDecoderTables<AlphabetSize>& dec,
                             uint16_t& out_sym) {
    if (dec.empty) return false;
    reader.refill_for_symbol();
    uint64_t code = 0;

    for (uint8_t len = 1; len <= kMaxCodeBits; ++len) {
        uint64_t bit = 0;
        if (!reader.read_bit(bit)) {
            return false;
        }
        code = (code << 1) | bit;
        if (dec.count[len] > 0 && code >= dec.first_code[len]) {
            const uint64_t idx = code - dec.first_code[len];
            if (idx < dec.count[len]) {
                out_sym = dec.sorted_symbols[dec.symbol_offset[len] + idx];
                return true;
            }
        }
    }
    return false;
}

// Streaming O(1)-RAM LZ77 Hash-Chain Matcher with 64KB sliding history window.
// Writes compact tokens to a temporary backing file while collecting exact
// symbol/distance frequencies and extra-bit counts.
class Lz77StreamTokenizer {
public:
    static constexpr size_t kWindowSize = 65536; // 64KB sliding history
    static constexpr size_t kMaxDistance = 65535;
    static constexpr size_t kMaxMatchLen = 258;
    static constexpr size_t kHashSize = 16384;
    static constexpr size_t kMaxChain = 32;

    Lz77StreamTokenizer()
        : buf_(kWindowSize + kChunkSize + kMaxMatchLen),
          head_(kHashSize, -1),
          prev_(kWindowSize, -1) {}

    struct Summary {
        std::array<uint64_t, kLzSymAlphabet> sym_freq{};
        std::array<uint64_t, kLzDistAlphabet> dist_freq{};
        uint64_t extra_bits_total = 0;
        uint64_t token_count = 0;
    };

    Summary tokenize_stream(ScopedFile& in_file, ScopedFile& tok_file) {
        Summary summary;
        std::array<uint8_t, kChunkSize> tok_buf{};
        size_t tok_pos = 0;

        auto flush_tok = [&]() {
            if (tok_pos > 0) {
                tok_file.write_exact(tok_buf.data(), tok_pos);
                tok_pos = 0;
            }
        };

        auto emit_literal = [&](uint8_t lit) {
            if (tok_pos + 2 > tok_buf.size()) flush_tok();
            tok_buf[tok_pos++] = 0x00;
            tok_buf[tok_pos++] = lit;
            ++summary.sym_freq[lit];
            ++summary.token_count;
        };

        auto emit_match = [&](uint16_t len, uint16_t dist) {
            if (tok_pos + 4 > tok_buf.size()) flush_tok();
            tok_buf[tok_pos++] = 0x01;
            tok_buf[tok_pos++] = static_cast<uint8_t>(len - 3);
            tok_buf[tok_pos++] = static_cast<uint8_t>(dist & 0xFFU);
            tok_buf[tok_pos++] = static_cast<uint8_t>((dist >> 8) & 0xFFU);

            uint16_t lsym = 0;
            uint32_t lextra = 0;
            uint8_t lbits = 0;
            encode_length(len, lsym, lextra, lbits);

            uint16_t dsym = 0;
            uint32_t dextra = 0;
            uint8_t dbits = 0;
            encode_distance(dist, dsym, dextra, dbits);

            ++summary.sym_freq[lsym];
            ++summary.dist_freq[dsym];
            summary.extra_bits_total += static_cast<uint64_t>(lbits) + static_cast<uint64_t>(dbits);
            ++summary.token_count;
        };

        int64_t buf_base_abs = 0;
        size_t pos = 0;
        size_t valid_end = 0;
        bool eof = false;

        while (!eof || pos < valid_end) {
            if (!eof && valid_end < kWindowSize + kChunkSize) {
                const size_t space = buf_.size() - valid_end;
                const size_t to_read = std::min(space, kChunkSize);
                const size_t n = in_file.read_some(buf_.data() + valid_end, to_read);
                if (n == 0) {
                    eof = true;
                } else {
                    valid_end += n;
                }
            }

            const size_t process_limit =
                eof ? valid_end : (valid_end > kMaxMatchLen ? valid_end - kMaxMatchLen : 0);

            while (pos < process_limit) {
                const int64_t abs_i = buf_base_abs + static_cast<int64_t>(pos);
                uint16_t best_len = 0;
                uint16_t best_dist = 0;

                if (pos + 3 <= valid_end) {
                    const uint32_t h = hash3(buf_[pos], buf_[pos + 1], buf_[pos + 2]);
                    int64_t cand_abs = head_[h];
                    size_t steps = 0;

                    while (cand_abs >= 0 && steps < kMaxChain) {
                        const int64_t dist = abs_i - cand_abs;
                        if (dist <= 0 || dist > static_cast<int64_t>(kMaxDistance)) {
                            break;
                        }

                        const size_t cand_pos = static_cast<size_t>(cand_abs - buf_base_abs);
                        const size_t max_len = std::min<size_t>(kMaxMatchLen, valid_end - pos);

                        size_t len = 0;
                        // Quick reject on current best_len boundary
                        if (best_len < max_len && buf_[cand_pos + best_len] == buf_[pos + best_len]) {
                            while (len < max_len && buf_[cand_pos + len] == buf_[pos + len]) {
                                ++len;
                            }
                            if (len >= 3 && len > best_len) {
                                best_len = static_cast<uint16_t>(len);
                                best_dist = static_cast<uint16_t>(dist);
                                if (best_len == max_len) break;
                            }
                        }

                        cand_abs = prev_[static_cast<size_t>(cand_abs) & (kWindowSize - 1)];
                        ++steps;
                    }

                    prev_[static_cast<size_t>(abs_i) & (kWindowSize - 1)] = head_[h];
                    head_[h] = abs_i;
                }

                if (best_len >= 3) {
                    emit_match(best_len, best_dist);
                    for (size_t k = 1; k < best_len; ++k) {
                        const size_t p = pos + k;
                        if (p + 3 <= valid_end) {
                            const int64_t abs_p = buf_base_abs + static_cast<int64_t>(p);
                            const uint32_t h2 = hash3(buf_[p], buf_[p + 1], buf_[p + 2]);
                            prev_[static_cast<size_t>(abs_p) & (kWindowSize - 1)] = head_[h2];
                            head_[h2] = abs_p;
                        }
                    }
                    pos += best_len;
                } else {
                    emit_literal(buf_[pos]);
                    ++pos;
                }
            }

            // Slide window so at most kWindowSize history remains behind pos
            if (pos > kWindowSize) {
                const size_t shift = pos - kWindowSize;
                const size_t rem = valid_end - shift;
                if (rem > 0) {
                    std::memmove(buf_.data(), buf_.data() + shift, rem);
                }
                buf_base_abs += static_cast<int64_t>(shift);
                pos -= shift;
                valid_end -= shift;
            }
        }

        flush_tok();
        tok_file.flush_file();
        return summary;
    }

private:
    static uint32_t hash3(uint8_t a, uint8_t b, uint8_t c) noexcept {
        const uint32_t v = (static_cast<uint32_t>(a) << 16) |
                           (static_cast<uint32_t>(b) << 8) |
                           static_cast<uint32_t>(c);
        return ((v * 2654435761u) >> 18) & (kHashSize - 1);
    }

    std::vector<uint8_t> buf_;
    std::vector<int64_t> head_;
    std::vector<int64_t> prev_;
};

} // namespace

const char* mode_to_string(Mode mode) noexcept {
    switch (mode) {
        case Mode::RawStore:
            return "0x00 (Raw Store)";
        case Mode::CanonicalHuffman:
            return "0x01 (Canonical Huffman)";
        case Mode::RleFastPath:
            return "0x02 (RLE Fast-Path)";
        case Mode::Lz77CanonicalHuffman:
            return "0x03 (LZ77 + Canonical Huffman)";
        default:
            return "Unknown";
    }
}

uint32_t compute_crc32_update(uint32_t crc, const uint8_t* data, size_t len) noexcept {
    uint32_t c = ~crc;
    for (size_t i = 0; i < len; ++i) {
        c = kCrc32Table[(c ^ data[i]) & 0xFFU] ^ (c >> 8U);
    }
    return ~c;
}

CompressionStats HardenedEngine::compress_file(const std::filesystem::path& input_path,
                                               const std::filesystem::path& output_path) {
    const auto start_tp = std::chrono::steady_clock::now();

    ScopedFile in_file(input_path, "rb");
    ScopedFile out_file(output_path, "wb");

    std::array<uint64_t, 256> freq{};
    std::array<uint8_t, kChunkSize> chunk{};
    uint64_t original_size = 0;
    uint32_t crc32 = 0;

    // Pass 1: 64KB chunk streaming -> frequency table + CRC32
    while (true) {
        const size_t n = in_file.read_some(chunk.data(), chunk.size());
        if (n == 0) break;
        original_size += n;
        crc32 = compute_crc32_update(crc32, chunk.data(), n);
        for (size_t i = 0; i < n; ++i) {
            ++freq[chunk[i]];
        }
    }

    uint32_t unique_symbols = 0;
    uint8_t single_symbol = 0;
    for (uint16_t s = 0; s < 256; ++s) {
        if (freq[s] > 0) {
            ++unique_symbols;
            single_symbol = static_cast<uint8_t>(s);
        }
    }

    std::array<uint8_t, 256> code_lengths{};
    std::array<uint32_t, 256> canonical_codes{};

    std::array<uint8_t, kLzSymAlphabet> lz_sym_lengths{};
    std::array<uint32_t, kLzSymAlphabet> lz_sym_codes{};
    std::array<uint8_t, kLzDistAlphabet> lz_dist_lengths{};
    std::array<uint32_t, kLzDistAlphabet> lz_dist_codes{};

    std::filesystem::path tok_path = output_path;
    tok_path += ".lztok";
    TempPathGuard tok_guard(tok_path);
    uint64_t lz_token_count = 0;

    Mode chosen_mode = Mode::RawStore;
    uint64_t predicted_output_size = kHeaderSize + original_size;

    // Pre-Calculation Check
    if (original_size == 0) {
        chosen_mode = Mode::RawStore;
        predicted_output_size = kHeaderSize;
    } else if (unique_symbols == 1) {
        const uint64_t rle_total = kHeaderSize + 1;
        if (rle_total >= original_size) {
            chosen_mode = Mode::RawStore;
            predicted_output_size = kHeaderSize + original_size;
        } else {
            chosen_mode = Mode::RleFastPath;
            predicted_output_size = rle_total;
        }
    } else {
        // Candidate 0x01: Order-0 Canonical Huffman
        compute_code_lengths<256>(freq, code_lengths);
        uint64_t huff_bits = 0;
        for (size_t s = 0; s < 256; ++s) {
            if (freq[s] > 0) {
                huff_bits += freq[s] * static_cast<uint64_t>(code_lengths[s]);
            }
        }
        const uint64_t huff_total = kHeaderSize + 256ULL + ((huff_bits + 7ULL) / 8ULL);

        // Candidate 0x03: Bounded-window LZ77 + Canonical Huffman
        bool has_lz_candidate = false;
        uint64_t lz_total = UINT64_MAX;
        if (original_size >= kLzMinEnableSize) {
            in_file.rewind_to_start();
            ScopedFile tok_file(tok_path, "wb");
            Lz77StreamTokenizer tokenizer;
            const auto lz_sum = tokenizer.tokenize_stream(in_file, tok_file);
            lz_token_count = lz_sum.token_count;

            compute_code_lengths<kLzSymAlphabet>(lz_sum.sym_freq, lz_sym_lengths);
            compute_code_lengths<kLzDistAlphabet>(lz_sum.dist_freq, lz_dist_lengths);

            uint64_t lz_bits = lz_sum.extra_bits_total;
            for (size_t s = 0; s < kLzSymAlphabet; ++s) {
                if (lz_sum.sym_freq[s] > 0) {
                    lz_bits += lz_sum.sym_freq[s] * static_cast<uint64_t>(lz_sym_lengths[s]);
                }
            }
            for (size_t d = 0; d < kLzDistAlphabet; ++d) {
                if (lz_sum.dist_freq[d] > 0) {
                    lz_bits += lz_sum.dist_freq[d] * static_cast<uint64_t>(lz_dist_lengths[d]);
                }
            }

            lz_total = kHeaderSize + kLzSymAlphabet + kLzDistAlphabet + ((lz_bits + 7ULL) / 8ULL);
            has_lz_candidate = true;
        }

        if (has_lz_candidate && lz_total < huff_total && lz_total < original_size) {
            chosen_mode = Mode::Lz77CanonicalHuffman;
            predicted_output_size = lz_total;
            build_canonical_codes<kLzSymAlphabet>(lz_sym_lengths, lz_sym_codes);
            build_canonical_codes<kLzDistAlphabet>(lz_dist_lengths, lz_dist_codes);
        } else if (huff_total < original_size) {
            chosen_mode = Mode::CanonicalHuffman;
            predicted_output_size = huff_total;
            build_canonical_codes<256>(code_lengths, canonical_codes);
        } else {
            chosen_mode = Mode::RawStore;
            predicted_output_size = kHeaderSize + original_size;
        }
    }

    // Write 18-byte smart container header
    std::array<uint8_t, kHeaderSize> header{};
    std::memcpy(header.data(), kMagic, 4);
    header[4] = kFormatVersion;
    header[5] = static_cast<uint8_t>(chosen_mode);
    write_u64_le(header.data() + 6, original_size);
    write_u32_le(header.data() + 14, crc32);
    out_file.write_exact(header.data(), header.size());

    if (chosen_mode == Mode::RawStore) {
        if (original_size > 0) {
            in_file.rewind_to_start();
            while (true) {
                const size_t n = in_file.read_some(chunk.data(), chunk.size());
                if (n == 0) break;
                out_file.write_exact(chunk.data(), n);
            }
        }
    } else if (chosen_mode == Mode::RleFastPath) {
        out_file.write_exact(&single_symbol, 1);
    } else if (chosen_mode == Mode::CanonicalHuffman) {
        // Canonical codebook serialization: 1 byte per symbol (256 bytes)
        out_file.write_exact(code_lengths.data(), code_lengths.size());

        in_file.rewind_to_start();
        BitWriter writer(out_file);
        while (true) {
            const size_t n = in_file.read_some(chunk.data(), chunk.size());
            if (n == 0) break;
            for (size_t i = 0; i < n; ++i) {
                const uint8_t sym = chunk[i];
                writer.write_bits(canonical_codes[sym], code_lengths[sym]);
            }
        }
        writer.flush();
    } else {
        // Mode::Lz77CanonicalHuffman (0x03)
        out_file.write_exact(lz_sym_lengths.data(), lz_sym_lengths.size());
        out_file.write_exact(lz_dist_lengths.data(), lz_dist_lengths.size());

        ScopedFile tok_file(tok_path, "rb");
        BitWriter writer(out_file);

        for (uint64_t t = 0; t < lz_token_count; ++t) {
            uint8_t tag = 0;
            tok_file.read_exact(&tag, 1);
            if (tag == 0x00) {
                uint8_t lit = 0;
                tok_file.read_exact(&lit, 1);
                writer.write_bits(lz_sym_codes[lit], lz_sym_lengths[lit]);
            } else {
                std::array<uint8_t, 3> params{};
                tok_file.read_exact(params.data(), params.size());
                const uint16_t len = static_cast<uint16_t>(params[0]) + 3U;
                const uint16_t dist = static_cast<uint16_t>(params[1]) |
                                      (static_cast<uint16_t>(params[2]) << 8U);

                uint16_t lsym = 0;
                uint32_t lextra = 0;
                uint8_t lbits = 0;
                encode_length(len, lsym, lextra, lbits);

                uint16_t dsym = 0;
                uint32_t dextra = 0;
                uint8_t dbits = 0;
                encode_distance(dist, dsym, dextra, dbits);

                writer.write_bits(lz_sym_codes[lsym], lz_sym_lengths[lsym]);
                if (lbits > 0) writer.write_bits(lextra, lbits);
                writer.write_bits(lz_dist_codes[dsym], lz_dist_lengths[dsym]);
                if (dbits > 0) writer.write_bits(dextra, dbits);
            }
        }
        writer.flush();
    }

    const auto end_tp = std::chrono::steady_clock::now();
    const double elapsed_ms = std::chrono::duration<double, std::milli>(end_tp - start_tp).count();

    return CompressionStats{
        chosen_mode,
        original_size,
        predicted_output_size,
        unique_symbols,
        crc32,
        elapsed_ms,
    };
}

DecompressionStats HardenedEngine::decompress_file(const std::filesystem::path& input_path,
                                                   const std::filesystem::path& output_path) {
    const auto start_tp = std::chrono::steady_clock::now();

    ScopedFile in_file(input_path, "rb");
    const uint64_t compressed_size = in_file.file_size();
    if (compressed_size < kHeaderSize) {
        throw std::runtime_error("Corrupt container: file smaller than 18-byte header");
    }

    std::array<uint8_t, kHeaderSize> header{};
    in_file.read_exact(header.data(), header.size());

    if (std::memcmp(header.data(), kMagic, 4) != 0) {
        throw std::runtime_error("Invalid container magic (expected HUFF)");
    }
    if (header[4] != kFormatVersion) {
        throw std::runtime_error("Unsupported container version");
    }

    const uint8_t raw_mode = header[5];
    if (raw_mode > 0x03) {
        throw std::runtime_error("Invalid compression mode in container header");
    }
    const Mode mode = static_cast<Mode>(raw_mode);
    const uint64_t original_size = read_u64_le(header.data() + 6);
    const uint32_t expected_crc32 = read_u32_le(header.data() + 14);

    ScopedFile out_file(output_path, "wb");
    std::array<uint8_t, kChunkSize> chunk{};
    uint32_t actual_crc32 = 0;

    if (mode == Mode::RawStore) {
        uint64_t remaining = original_size;
        while (remaining > 0) {
            const size_t to_read = static_cast<size_t>(std::min<uint64_t>(remaining, chunk.size()));
            in_file.read_exact(chunk.data(), to_read);
            out_file.write_exact(chunk.data(), to_read);
            actual_crc32 = compute_crc32_update(actual_crc32, chunk.data(), to_read);
            remaining -= to_read;
        }
    } else if (mode == Mode::RleFastPath) {
        if (original_size == 0) {
            throw std::runtime_error("Corrupt RLE container: original_size cannot be 0");
        }
        uint8_t sym = 0;
        in_file.read_exact(&sym, 1);
        chunk.fill(sym);
        uint64_t remaining = original_size;
        while (remaining > 0) {
            const size_t to_write = static_cast<size_t>(std::min<uint64_t>(remaining, chunk.size()));
            out_file.write_exact(chunk.data(), to_write);
            actual_crc32 = compute_crc32_update(actual_crc32, chunk.data(), to_write);
            remaining -= to_write;
        }
    } else if (mode == Mode::CanonicalHuffman) {
        if (original_size == 0) {
            throw std::runtime_error("Corrupt Huffman container: original_size cannot be 0");
        }
        std::array<uint8_t, 256> code_lengths{};
        in_file.read_exact(code_lengths.data(), code_lengths.size());
        const auto dec = build_decoder_tables<256>(code_lengths, false);

        BitReader reader(in_file);
        uint64_t remaining = original_size;
        size_t out_pos = 0;

        while (remaining > 0) {
            uint16_t out_sym = 0;
            if (!decode_canonical_symbol<256>(reader, dec, out_sym)) {
                throw std::runtime_error("Corrupt or truncated Huffman bitstream");
            }

            chunk[out_pos++] = static_cast<uint8_t>(out_sym);
            --remaining;
            if (out_pos == chunk.size() || remaining == 0) {
                out_file.write_exact(chunk.data(), out_pos);
                actual_crc32 = compute_crc32_update(actual_crc32, chunk.data(), out_pos);
                out_pos = 0;
            }
        }
    } else {
        // Mode::Lz77CanonicalHuffman (0x03)
        if (original_size == 0) {
            throw std::runtime_error("Corrupt LZ77 container: original_size cannot be 0");
        }

        std::array<uint8_t, kLzSymAlphabet> sym_lengths{};
        std::array<uint8_t, kLzDistAlphabet> dist_lengths{};
        in_file.read_exact(sym_lengths.data(), sym_lengths.size());
        in_file.read_exact(dist_lengths.data(), dist_lengths.size());

        const auto sym_dec = build_decoder_tables<kLzSymAlphabet>(sym_lengths, false);
        const auto dist_dec = build_decoder_tables<kLzDistAlphabet>(dist_lengths, true);

        BitReader reader(in_file);
        std::vector<uint8_t> ring(Lz77StreamTokenizer::kWindowSize, 0);
        size_t ring_pos = 0;
        size_t out_pos = 0;
        uint64_t written = 0;

        auto emit_byte = [&](uint8_t b) {
            ring[ring_pos & (Lz77StreamTokenizer::kWindowSize - 1)] = b;
            ++ring_pos;
            chunk[out_pos++] = b;
            ++written;
            if (out_pos == chunk.size()) {
                out_file.write_exact(chunk.data(), out_pos);
                actual_crc32 = compute_crc32_update(actual_crc32, chunk.data(), out_pos);
                out_pos = 0;
            }
        };

        while (written < original_size) {
            uint16_t sym = 0;
            if (!decode_canonical_symbol<kLzSymAlphabet>(reader, sym_dec, sym)) {
                throw std::runtime_error("Corrupt or truncated LZ77 symbol bitstream");
            }

            if (sym < 256) {
                emit_byte(static_cast<uint8_t>(sym));
            } else {
                const size_t len_idx = static_cast<size_t>(sym - 256);
                uint32_t lextra = 0;
                if (!reader.read_bits(kLenExtraBits[len_idx], lextra)) {
                    throw std::runtime_error("Truncated LZ77 length extra bits");
                }
                const uint32_t match_len = static_cast<uint32_t>(kLenBase[len_idx]) + lextra;

                uint16_t dsym = 0;
                if (!decode_canonical_symbol<kLzDistAlphabet>(reader, dist_dec, dsym)) {
                    throw std::runtime_error("Corrupt or truncated LZ77 distance bitstream");
                }
                uint32_t dextra = 0;
                if (!reader.read_bits(kDistExtraBits[dsym], dextra)) {
                    throw std::runtime_error("Truncated LZ77 distance extra bits");
                }
                const uint32_t match_dist = kDistBase[dsym] + dextra;

                if (match_dist == 0 || match_dist > written || match_dist > Lz77StreamTokenizer::kMaxDistance) {
                    throw std::runtime_error("Invalid LZ77 match distance");
                }
                if (written + match_len > original_size) {
                    throw std::runtime_error("Invalid LZ77 match length exceeds original_size");
                }

                for (uint32_t k = 0; k < match_len; ++k) {
                    const uint8_t b = ring[(ring_pos - match_dist) & (Lz77StreamTokenizer::kWindowSize - 1)];
                    emit_byte(b);
                }
            }
        }

        if (out_pos > 0) {
            out_file.write_exact(chunk.data(), out_pos);
            actual_crc32 = compute_crc32_update(actual_crc32, chunk.data(), out_pos);
        }
    }

    // Ensure no unexpected trailing bytes beyond container payload
    uint8_t extra = 0;
    if (in_file.read_some(&extra, 1) != 0) {
        throw std::runtime_error("Corrupt container: unexpected trailing bytes");
    }

    if (actual_crc32 != expected_crc32) {
        throw std::runtime_error("CRC32 mismatch during decompression");
    }

    const auto end_tp = std::chrono::steady_clock::now();
    const double elapsed_ms = std::chrono::duration<double, std::milli>(end_tp - start_tp).count();

    return DecompressionStats{
        mode,
        compressed_size,
        original_size,
        actual_crc32,
        elapsed_ms,
    };
}

} // namespace huffstream
