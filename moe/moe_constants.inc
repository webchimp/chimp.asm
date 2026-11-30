; ============================================================================
; moe_constants.inc — .asmbin v3 layout, tensor descriptors, extra g_ctx fields
; (design spec section 4). Builds on shared/constants.inc, whose CTX_* offsets
; are kept so shared/tokenizer.asm works unchanged.
; ============================================================================

%include "constants.inc"

%define ASMBIN_VERSION_V3   3

; --- .asmbin v3 header (256 bytes) ---
%define H3_MAGIC            0
%define H3_VERSION          4
%define H3_DIM              8
%define H3_N_LAYERS         12
%define H3_N_HEADS          16
%define H3_N_KV_HEADS       20
%define H3_HEAD_DIM         24
%define H3_VOCAB_SIZE       28
%define H3_N_EXPERTS        32
%define H3_N_EXP_USED       36
%define H3_EXPERT_FF        40
%define H3_MAX_SEQ_LEN      44
%define H3_RMS_EPS          48
%define H3_ROPE_THETA       52
%define H3_EOS_1            56
%define H3_EOS_2            60
%define H3_HT_MASK          64
%define H3_FLAGS            68
%define H3_OFF_TOKENIZER    72
%define H3_OFF_TENSOR_TABLE 80
%define H3_OFF_TOKEN_EMBD   88
%define H3_TOKEN_EMBD_TYPE  96
%define H3_OFF_OUTPUT       104
%define H3_OUTPUT_TYPE      112
%define H3_OFF_OUTPUT_NORM  120
%define H3_FILE_SIZE        128
%define H3_SIZE             256

%define H3_FLAG_QK_NORM         1
%define H3_FLAG_NORM_TOPK_PROB  2

; --- Tensor table: n_layers x 12 descriptors of 16 bytes ---
%define TT_N_PER_LAYER      12
%define TT_ENTRY            16
%define TT_LAYER_STRIDE     (TT_N_PER_LAYER * TT_ENTRY)
%define TD_OFFSET           0           ; uint64 absolute file offset
%define TD_TYPE             8           ; uint32 GGML type
%define TD_ROW_BYTES        12          ; uint32 bytes per row of K elements

%define T_ATTN_NORM         0
%define T_ATTN_Q            1
%define T_ATTN_K            2
%define T_ATTN_V            3
%define T_ATTN_Q_NORM       4
%define T_ATTN_K_NORM       5
%define T_ATTN_OUTPUT       6
%define T_FFN_NORM          7
%define T_FFN_GATE_INP      8
%define T_FFN_GATE_EXPS     9
%define T_FFN_UP_EXPS       10
%define T_FFN_DOWN_EXPS     11

; --- GGML tensor types and K-quant block sizes ---
%define GT_F32              0
%define GT_Q4_K             12
%define GT_Q6_K             14
%define QK_K                256
%define Q4K_BLOCK_BYTES     144         ; d f16, dmin f16, scales[12], qs[128]
%define Q6K_BLOCK_BYTES     210         ; ql[128], qh[64], scales[16] int8, d f16
%define Q8K_BLOCK_BYTES     292         ; d f32, qs[256] int8, bsums[16] int16
%define Q8K_QS              4
%define Q8K_BSUMS           260

; --- Sanity limits checked by model3_init ---
%define MAX_LAYERS          256
%define MAX_EXPERTS_USED    16
%define MAX_DIM             16384       ; multiple of 256
%define MAX_HEADS           256
%define MAX_HEAD_DIM        512         ; multiple of 32
%define MAX_VOCAB           4194304
%define MAX_EXPERTS         1024
%define MAX_EXPERT_FF       65536       ; multiple of 256
%define MAX_CTX             1048576     ; header max_seq_len and --ctx
%define TOK_HT_SLOTS        524288      ; merge hash table of tokenizer.asm (2^19)
%define TOK_HT_MASK         (TOK_HT_SLOTS - 1)
%define TOK_HT_ENTRY        16

; --- Extra g_ctx fields (after the shared CTX_* block) ---
%define CTX3_TT_PTR         (CTX_SIZE + 0)
%define CTX3_EMB_TYPE       (CTX_SIZE + 8)
%define CTX3_OUT_PTR        (CTX_SIZE + 16)
%define CTX3_OUT_TYPE       (CTX_SIZE + 24)
%define CTX3_N_EXPERTS      (CTX_SIZE + 32)
%define CTX3_N_EXP_USED     (CTX_SIZE + 40)
%define CTX3_EXPERT_FF      (CTX_SIZE + 48)
%define CTX3_FLAGS          (CTX_SIZE + 56)
%define CTX3_FILE_VER       (CTX_SIZE + 64)
%define CTX3_EMB_ROW_BYTES  (CTX_SIZE + 72)     ; bytes per token_embd row
%define CTX3_OUT_ROW_BYTES  (CTX_SIZE + 80)     ; bytes per output row
%define CTX3_OUT_DESC       (CTX_SIZE + 88)     ; 16 B, TD_* layout: output as a table entry
%define CTX3_PROF           (CTX_SIZE + 232)    ; u64 1 = --profile (moe/prof.asm)
%define CTX3_BATCH          (CTX_SIZE + 240)    ; u64 tokens per prefill block (1 = token by token)
%define CTX3_TOKS           (CTX_SIZE + 248)    ; u32[max_seq]: token id of every cache position
%define CTX3_MODEL_ID       (CTX_SIZE + 256)    ; u64 model identity (model3_identity)
%define CTX3_SIZE           (CTX_SIZE + 512)

; --- model3_init error codes and process exit codes ---
%define ERR_OPEN            -3
%define ERR_HEADER          -4
%define ERR_MMAP            -5

%define EXIT_USAGE          1
%define EXIT_CPU            2
%define EXIT_OPEN           3
%define EXIT_HEADER         4
%define EXIT_MMAP           5

%define SYS_madvise         28
%define SYS_sched_getaffinity 204
%define MADV_WILLNEED       3
%define MADV_POPULATE_READ  22          ; Linux >= 5.14: pre-fault like MAP_POPULATE
%define EINVAL              22

; --- Segment jobs (moe/jobs.asm, moe/pool.asm; spec section 7) ---
; A job is a list of segments; its rows are numbered globally in segment order and
; the pool splits [0, JOB_TOTAL) among threads. Each row is computed by exactly one
; kernel call, so results do not depend on the number of threads.
%define SEG_KQ              1           ; rows of a Q4_K / Q6_K matrix (matmul_kq_range)
%define SEG_ATTN            2           ; attention heads (gqa_attn_range)
%define SEG_KIND            0           ; uint32 SEG_KQ / SEG_ATTN
%define SEG_TYPE            4           ; uint32 GGML type (SEG_KQ)
%define SEG_ROW_BYTES       8           ; uint32 (SEG_KQ)
%define SEG_W               16          ; SEG_KQ: matrix base | SEG_ATTN: layer_kv_base (bytes)
%define SEG_X               24          ; SEG_KQ: Q8_K input | SEG_ATTN: (gqa << 32) | f32 scale
%define SEG_OUT             32          ; SEG_KQ: f32 out, indexed by local row
%define SEG_K               40          ; SEG_KQ: K
%define SEG_ROWS            48          ; rows (SEG_KQ) or heads (SEG_ATTN)
%define SEG_ARG             56          ; SEG_ATTN: pos
%define SEG_SIZE            64
%define JOB_NSEG            0           ; uint64 number of segments
%define JOB_TOTAL           8           ; uint64 sum of SEG_ROWS
%define JOB_SEGS            64          ; first segment
%define JOB_MAX_SEGS        (2 * MAX_EXPERTS_USED)
%define JOB_SIZE            (JOB_SEGS + JOB_MAX_SEGS * SEG_SIZE)
; SEG_X of the attention segments (job_add_attn); model3_alloc fills it
%define CTX3_ATT_PACK       (CTX_SIZE + 160)    ; (n_heads / n_kv_heads) << 32 | f32 1/sqrt(head_dim)

; --- Forward-pass buffers and state (model3_alloc) ---
%define CTX3_BUF_XQ8        (CTX_SIZE + 104)    ; Q8_K activations, max(dim, q_dim) values
%define CTX3_BUF_ROUTER     (CTX_SIZE + 112)    ; f32[n_experts] router logits / probs
%define CTX3_BUF_SEL        (CTX_SIZE + 120)    ; u32 idx[n_used], then f32 w[n_used]
%define CTX3_BUF_GU         (CTX_SIZE + 128)    ; f32[n_used][2][expert_ff]: gate, up
%define CTX3_BUF_HQ         (CTX_SIZE + 136)    ; Q8_K h of each chosen expert
%define CTX3_BUF_Y          (CTX_SIZE + 144)    ; f32[n_used][dim] expert outputs
%define CTX3_BUF_JOB        (CTX_SIZE + 152)    ; one job descriptor (JOB_SIZE)
%define CTX3_HQ_STRIDE      (CTX_SIZE + 168)    ; bytes per expert in CTX3_BUF_HQ
%define CTX3_KV_HEAD_STRIDE (CTX_SIZE + 176)    ; max_seq * head_dim * 2 (f16 cache)
%define CTX3_KV_LAYER_STRIDE (CTX_SIZE + 184)   ; n_kv_heads * CTX3_KV_HEAD_STRIDE
%define CTX3_DUMP_FD        (CTX_SIZE + 192)    ; --dump file descriptor, -1 = off

; --- Generation session (moe/session.asm) and sampling (moe/sample.asm) ---
%define CTX3_POS            (CTX_SIZE + 200)    ; u64 tokens already in the KV cache
%define CTX3_PENDING        (CTX_SIZE + 208)    ; u64 last sampled token, not forwarded; -1 = none
%define CTX3_RNG            (CTX_SIZE + 216)    ; u64 xorshift64* state (sample_logits)
%define CTX3_TEMP           (CTX_SIZE + 224)    ; f32 temperature; 0 = greedy
%define CTX3_TOP_P          (CTX_SIZE + 228)    ; f32 top-p in (0, 1]
%define GEN_EOS             0                   ; session_generate: sampled EOS (not printed)
%define GEN_LIMIT           1                   ; printed the requested number of tokens
%define GEN_CTX             2                   ; the context is full
%define MAX_TOK_TEXT        65536               ; bytes of a prompt / chat message / --tokenize text
%define TURN_EXTRA          64                  ; template tokens around a message (chat_build)
; token slots tok_encode may need for MAX_TOK_TEXT bytes of text plus a turn's template:
; an invalid UTF-8 byte becomes EF BF BD (U+FFFD), 3 bytes before the BPE merges
%define MAX_TOK_IDS         (3 * MAX_TOK_TEXT + TURN_EXTRA)

; --- Machine mode (moe/serve.asm, moe/special.asm) ---
%define MAX_SERVE_TEXT      1048576             ; bytes of a FEED / TOKENIZE payload
%define MAX_SERVE_IDS       (3 * MAX_SERVE_TEXT + 64)   ; tok_encode's 3 * len rule
%define SERVE_DEFAULT_CTX   32768               ; --serve without --ctx (Qwen3's native context)

; --- --dump file (format in tools/moe_dump.py) ---
%define DUMP_MAGIC          0x44454F4D  ; "MOED"
%define DUMP_VERSION        1

; --- --profile stages (moe/prof.asm) ---
%define PROF_EMB            0
%define PROF_ROW            1           ; per-token work: norms, Q8_K, RoPE, stores, SiLU, sums
%define PROF_QKV            2
%define PROF_ATTN           3
%define PROF_WO             4
%define PROF_ROUTER         5
%define PROF_GU             6
%define PROF_DOWN           7
%define PROF_OUT            8
%define PROF_IDLE           9
%define PROF_N              10

; --- --bench-pp ids: xorshift64* (12, 25, 27) from a fixed seed ---
%define PP_SEED             0x9E3779B97F4A7C15
%define PP_MULT             0x2545F4914F6CDD1D

; --- KV cache arithmetic version and FNV-1a 64 (moe/kvfile.asm, prefill spec 10.1 and 10.3) ---
; KVFMT goes up whenever anything that changes a bit of the cached k / v changes (embedding, kernels,
; norms, RoPE, f16 rounding): tests/tools/test_kvfile.py keeps a fingerprint of it.
%define KVFMT               1
%define FNV_OFFSET          0xCBF29CE484222325
%define FNV_PRIME           0x100000001B3

; --- .kvc file (moe/kvfile.asm, prefill spec 10.3) ---
%define KVC_MAGIC           0x43564B43  ; "CKVC"
%define KVC_VERSION         1
%define KVC_HDR             4096
%define KVL_FORMAT          -100000     ; kv_load results that are not -errno
%define KVL_MODEL           -100001
%define KVL_CTX             -100002
%define MAX_PATH            4096        ; bytes of a SAVE / LOAD path
