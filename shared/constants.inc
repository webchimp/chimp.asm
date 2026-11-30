; ============================================================================
; constants.inc — Linux x86-64 syscalls, tokenizer section layout and the shared
; g_ctx fields (CTX_*). From llm.asm (alesha-pro, MIT); the .asmbin v1/v2 header and
; the fixed Qwen3-0.6B chat-token ids of the old engine were removed with it. The
; .asmbin v3 layout and the CTX3_* fields live in moe/moe_constants.inc.
; ============================================================================

; --- Linux x86-64 syscall numbers ---
%define SYS_read            0
%define SYS_write           1
%define SYS_close           3
%define SYS_fstat           5
%define SYS_mmap            9
%define SYS_munmap          11
%define SYS_pread64         17
%define SYS_pwrite64        18
%define SYS_getpid          39
%define SYS_clone           56
%define SYS_exit            60
%define SYS_futex           202
%define SYS_clock_gettime   228
%define SYS_exit_group      231
%define SYS_openat          257
%define SYS_unlinkat        263
%define SYS_renameat        264

; --- Linux file / mmap / clone / futex constants ---
%define AT_FDCWD            -100
%define O_RDONLY            0
%define O_WRONLY            1
%define O_CREAT             0x40
%define O_EXCL              0x80
%define O_NONBLOCK          0x800
%define O_CLOEXEC           0x80000
%define O_WRONLY_CREAT_TR   0x241       ; O_WRONLY | O_CREAT | O_TRUNC
%define MODE_0644           0o644
%define MODE_0600           0o600
%define EIO                 5
%define EISDIR              21
%define PROT_READ           1
%define PROT_RW             3           ; PROT_READ | PROT_WRITE
%define MAP_PRIVATE         2
%define MAP_PRIV_ANON       0x22        ; MAP_PRIVATE | MAP_ANONYMOUS
%define CLOCK_MONOTONIC     1

; CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD
%define CLONE_THREAD_FLAGS  0x00010F00
%define FUTEX_WAIT_PRIVATE  128
%define FUTEX_WAKE_PRIVATE  129
%define FUTEX_WAKE_ALL      0x7FFFFFFF

; struct stat (x86-64 Linux): st_mode (u32) at offset 24, st_size at offset 48, total size 144
%define STAT_SIZE           144
%define STAT_ST_MODE        24
%define STAT_ST_SIZE        48
%define S_IFMT              0xF000
%define S_IFDIR             0x4000
%define S_IFREG             0x8000

; --- .asmbin magic (all versions) ---
%define ASMBIN_MAGIC        0x4C4D5341  ; "ASML"

; --- Tokenizer Section Header Offsets (relative to base + off_tokenizer) ---
%define TOKH_OFF_B2T        0
%define TOKH_OFF_OFFSETS    8
%define TOKH_OFF_BYTES      16
%define TOKH_OFF_HT         24

; Merge hash table entry (16 bytes): { uint64 key, uint32 merged_id, uint32 rank }
%define HT_KEY              0
%define HT_MERGED           8
%define HT_RANK             12
%define HT_EMPTY_RANK       0xFFFFFFFF
%define HT_SHIFT            45          ; 64 - 19 (524,288 slots)
%define FIB_MULT_64         0x9E3779B97F4A7C15

; --- Limits ---
%define MAX_THREADS         64
%define WORKER_STACK_SIZE   65536

; --- Runtime Context Struct (g_ctx; moe/moe_constants.inc adds CTX3_* after CTX_SIZE) ---
%define CTX_MMAP_BASE       0
%define CTX_MMAP_SIZE       8
%define CTX_ARENA_BASE      16
%define CTX_ARENA_SIZE      24

%define CTX_B2T_PTR         32
%define CTX_TOK_OFFS_PTR    40
%define CTX_TOK_BYTES_PTR   48
%define CTX_HT_PTR          56
%define CTX_EMB_PTR         64
%define CTX_LAYERS_PTR      72
%define CTX_FINAL_NORM_PTR  80

%define CTX_DIM             88
%define CTX_HIDDEN_DIM      96
%define CTX_N_LAYERS        104
%define CTX_N_HEADS         112
%define CTX_N_KV_HEADS      120
%define CTX_HEAD_DIM        128
%define CTX_Q_DIM           136
%define CTX_KV_DIM          144
%define CTX_VOCAB_SIZE      152
%define CTX_MAX_SEQ         160
%define CTX_LAYER_STRIDE    168
%define CTX_HT_MASK         176
%define CTX_EOS_1           184
%define CTX_EOS_2           192
%define CTX_RMS_EPS         200         ; float32 (4B)
%define CTX_ROPE_THETA      204         ; float32 (4B)

; Scratch & KV-cache pointers (inside mmap arena)
%define CTX_BUF_X           208
%define CTX_BUF_XB          216
%define CTX_BUF_Q           224
%define CTX_BUF_K           232
%define CTX_BUF_V           240
%define CTX_BUF_ATT_OUT     248
%define CTX_BUF_ATT_SCR     256
%define CTX_BUF_GATE        264
%define CTX_BUF_UP          272
%define CTX_BUF_LOGITS      280
%define CTX_BUF_XQ          288
%define CTX_BUF_XS          296
%define CTX_BUF_INV_FREQ    304
%define CTX_BUF_COS         312
%define CTX_BUF_SIN         320
%define CTX_BUF_K_CACHE     328
%define CTX_BUF_V_CACHE     336
%define CTX_BUF_PROMPT      344
%define CTX_BUF_GEN         352
%define CTX_BUF_PROBS       360         ; f32 probs[vocab] + u32 scratch[vocab] (sample_logits:
                                        ; the bit patterns of the candidate p, not token ids)
%define CTX_FP16_SCALES     368         ; unused (old Q8_0 engine), kept for the layout
%define CTX_SCALE_SHIFT     372         ; unused (old Q8_0 engine), kept for the layout
%define CTX_SIZE            384
