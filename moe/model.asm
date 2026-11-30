; ============================================================================
; model.asm — .asmbin v3 loader and arena for the Qwen3-MoE engine
;   model3_init : maps the file and validates all of it before anything walks a
;                 tensor: dims and limits, tokenizer sub-arrays and the 2^19-slot
;                 merge table, and for every tensor its alignment, type, row_bytes
;                 and full extent (rows x row_bytes, all experts) inside the file.
;   model3_alloc: one anonymous arena with the activations and the KV cache.
;   model3_populate: pre-faults the mapped weights once the CLI has validated
;                 everything (madvise MADV_POPULATE_READ).
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern sys_openat_ro
extern sys_close
extern sys_fstat
extern sys_munmap
extern sys_mmap_anon
extern init_rope_freqs

section .text

global g_ctx
global model3_init
global model3_alloc
global model3_populate

%define SLOT_TAB    (STAT_SIZE + 8)     ; 12 x {u64 K, u64 rows} on the stack
%define INIT_FRAME  (STAT_SIZE + 8 + TT_N_PER_LAYER * 16)

; Copy a u32 header field (offset %2) into a u64 g_ctx slot (offset %1).
; r15 = mmap base, rbx = &g_ctx.
%macro HDR_TO_CTX 2
    mov     eax, [r15 + %2]
    mov     [rbx + %1], rax
%endmacro

; File offset in %1 must be 64-byte aligned and inside the file (r14 = size).
%macro CHECK_OFF 1
    test    %1, 63
    jnz     .bad
    cmp     %1, r14
    jae     .bad
%endmacro

; [%1, %1 + %2) must lie inside the file: %1 <= size and %2 <= size - %1.
; %1, %2 = 64-bit registers other than r8. Clobbers r8.
%macro CHECK_EXTENT 2
    cmp     %1, r14
    ja      .bad
    mov     r8, r14
    sub     r8, %1
    cmp     %2, r8
    ja      .bad
%endmacro

; Unsigned 64-bit value %1 (register or memory) must be in [%2, %3]. Clobbers rax.
%macro CHECK_RANGE 3
    mov     rax, %1
    cmp     rax, %2
    jb      .bad
    cmp     rax, %3
    ja      .bad
%endmacro

; Expected bytes per row of K elements (%2, 64-bit register other than rax/rdx) for
; the GGML type in %1 (32-bit register other than eax/edx): rax = row bytes,
; edx = type bit (1 = F32, 2 = Q4_K, 4 = Q6_K). Any other type -> .bad.
%macro EXPECT_ROW 2
    cmp     %1, GT_F32
    jne     %%not_f32
    lea     rax, [%2 * 4]
    mov     edx, 1
    jmp     %%done
%%not_f32:
    cmp     %1, GT_Q4_K
    jne     %%not_q4
    mov     rax, %2
    shr     rax, 8
    imul    rax, rax, Q4K_BLOCK_BYTES
    mov     edx, 2
    jmp     %%done
%%not_q4:
    cmp     %1, GT_Q6_K
    jne     .bad
    mov     rax, %2
    shr     rax, 8
    imul    rax, rax, Q6K_BLOCK_BYTES
    mov     edx, 4
%%done:
%endmacro

; Tokenizer sub-array: relative offset in field %1 of the tokenizer header (r11 =
; header pointer, r9 = its file offset), %2 = byte length (64-bit register other than
; rax/rcx/r8). Checks it lies inside the file and stores the pointer in g_ctx field %3.
%macro TOK_SUB 3
    mov     rcx, [r11 + %1]
    cmp     rcx, r14
    ja      .bad
    add     rcx, r9
    CHECK_EXTENT rcx, %2
    lea     rax, [r15 + rcx]
    mov     [rbx + %3], rax
%endmacro

; One slot of the per-layer shape table: K and total rows (all experts).
%macro SLOT 3
    mov     [rsp + SLOT_TAB + %1 * 16], %2
    mov     [rsp + SLOT_TAB + %1 * 16 + 8], %3
%endmacro

; ----------------------------------------------------------------------------
; int64 model3_init(const char *path)
; rdi = path. Maps the file without MAP_POPULATE (cheap: the CLI validates its
; arguments and the prompt first; model3_populate pre-faults the weights later).
; Returns 0, ERR_OPEN, ERR_HEADER or ERR_MMAP. On ERR_HEADER the file is unmapped
; and g_ctx is all zeros.
; ----------------------------------------------------------------------------
model3_init:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, INIT_FRAME             ; 48 + 344 + 8 (ret) = 400 = 16 * 25

    lea     rbx, [rel g_ctx]

    call    sys_openat_ro               ; rdi = path
    test    rax, rax
    js      .err_open
    mov     r13, rax                    ; fd

    mov     rdi, r13
    mov     rsi, rsp
    call    sys_fstat
    test    rax, rax
    js      .err_open_close
    mov     r14, [rsp + STAT_ST_SIZE]   ; file size
    cmp     r14, H3_SIZE
    jb      .err_hdr_close

    ; mmap(NULL, size, PROT_READ, MAP_PRIVATE, fd, 0)
    xor     edi, edi
    mov     rsi, r14
    mov     edx, PROT_READ
    mov     r10d, MAP_PRIVATE
    mov     r8, r13
    xor     r9d, r9d
    mov     eax, SYS_mmap
    syscall
    mov     r15, rax                    ; mmap base (or -errno)

    mov     rdi, r13
    call    sys_close
    cmp     r15, -4096
    ja      .err_mmap                   ; -4095 .. -1 => error

    ; --- header ---
    cmp     dword [r15 + H3_MAGIC], ASMBIN_MAGIC
    jne     .bad
    mov     eax, [r15 + H3_VERSION]
    cmp     eax, ASMBIN_VERSION_V3
    jne     .bad
    mov     [rbx + CTX3_FILE_VER], rax
    cmp     [r15 + H3_FILE_SIZE], r14
    jne     .bad
    ; the engine always applies QK-Norm and renormalizes the top-k router weights
    cmp     dword [r15 + H3_FLAGS], H3_FLAG_QK_NORM | H3_FLAG_NORM_TOPK_PROB
    jne     .bad

    mov     [rbx + CTX_MMAP_BASE], r15
    mov     [rbx + CTX_MMAP_SIZE], r14

    HDR_TO_CTX CTX_DIM,          H3_DIM
    HDR_TO_CTX CTX_N_LAYERS,     H3_N_LAYERS
    HDR_TO_CTX CTX_N_HEADS,      H3_N_HEADS
    HDR_TO_CTX CTX_N_KV_HEADS,   H3_N_KV_HEADS
    HDR_TO_CTX CTX_HEAD_DIM,     H3_HEAD_DIM
    HDR_TO_CTX CTX_VOCAB_SIZE,   H3_VOCAB_SIZE
    HDR_TO_CTX CTX3_N_EXPERTS,   H3_N_EXPERTS
    HDR_TO_CTX CTX3_N_EXP_USED,  H3_N_EXP_USED
    HDR_TO_CTX CTX3_EXPERT_FF,   H3_EXPERT_FF
    HDR_TO_CTX CTX_MAX_SEQ,      H3_MAX_SEQ_LEN
    HDR_TO_CTX CTX_EOS_1,        H3_EOS_1
    HDR_TO_CTX CTX_EOS_2,        H3_EOS_2
    HDR_TO_CTX CTX_HT_MASK,      H3_HT_MASK
    HDR_TO_CTX CTX3_FLAGS,       H3_FLAGS
    mov     eax, [r15 + H3_RMS_EPS]
    mov     [rbx + CTX_RMS_EPS], eax
    mov     eax, [r15 + H3_ROPE_THETA]
    mov     [rbx + CTX_ROPE_THETA], eax

    ; --- dims and limits (the kernels need K % 256 == 0 and head_dim % 32 == 0) ---
    CHECK_RANGE [rbx + CTX_N_LAYERS], 1, MAX_LAYERS
    CHECK_RANGE [rbx + CTX_DIM], QK_K, MAX_DIM
    test    qword [rbx + CTX_DIM], QK_K - 1
    jnz     .bad
    CHECK_RANGE [rbx + CTX_N_HEADS], 1, MAX_HEADS
    CHECK_RANGE [rbx + CTX_N_KV_HEADS], 1, MAX_HEADS
    mov     rax, [rbx + CTX_N_HEADS]
    xor     edx, edx
    div     qword [rbx + CTX_N_KV_HEADS]
    test    rdx, rdx                    ; n_heads % n_kv_heads (also rejects kv > heads)
    jnz     .bad
    CHECK_RANGE [rbx + CTX_HEAD_DIM], 32, MAX_HEAD_DIM
    test    qword [rbx + CTX_HEAD_DIM], 31
    jnz     .bad
    mov     rax, [rbx + CTX_N_HEADS]
    imul    rax, [rbx + CTX_HEAD_DIM]
    mov     [rbx + CTX_Q_DIM], rax
    test    rax, QK_K - 1               ; q_dim is the K of attn_output
    jnz     .bad
    mov     rax, [rbx + CTX_N_KV_HEADS]
    imul    rax, [rbx + CTX_HEAD_DIM]
    mov     [rbx + CTX_KV_DIM], rax
    CHECK_RANGE [rbx + CTX_VOCAB_SIZE], 1, MAX_VOCAB
    CHECK_RANGE [rbx + CTX3_N_EXPERTS], 1, MAX_EXPERTS
    CHECK_RANGE [rbx + CTX3_N_EXP_USED], 1, MAX_EXPERTS_USED
    mov     rax, [rbx + CTX3_N_EXP_USED]
    cmp     rax, [rbx + CTX3_N_EXPERTS]
    ja      .bad
    CHECK_RANGE [rbx + CTX3_EXPERT_FF], QK_K, MAX_EXPERT_FF
    test    qword [rbx + CTX3_EXPERT_FF], QK_K - 1
    jnz     .bad
    CHECK_RANGE [rbx + CTX_MAX_SEQ], 1, MAX_CTX
    mov     rax, [rbx + CTX_VOCAB_SIZE]
    cmp     [rbx + CTX_EOS_1], rax
    jae     .bad
    cmp     [rbx + CTX_EOS_2], rax
    jae     .bad
    cmp     qword [rbx + CTX_HT_MASK], TOK_HT_MASK  ; tok_encode_bpe assumes 2^19 slots
    jne     .bad

    ; --- tokenizer: header, byte_to_tok[256], offsets[vocab + 1], bytes, merge table ---
    mov     r9, [r15 + H3_OFF_TOKENIZER]
    CHECK_OFF r9
    mov     r10d, 64
    CHECK_EXTENT r9, r10
    lea     r11, [r15 + r9]
    mov     r10d, 256 * 4
    TOK_SUB TOKH_OFF_B2T, r10, CTX_B2T_PTR
    mov     r10, [rbx + CTX_VOCAB_SIZE]
    lea     r10, [r10 * 4 + 4]
    TOK_SUB TOKH_OFF_OFFSETS, r10, CTX_TOK_OFFS_PTR
    mov     rdx, [rbx + CTX_VOCAB_SIZE]
    mov     r10d, [rax + rdx * 4]       ; offsets[vocab] = total token bytes
    TOK_SUB TOKH_OFF_BYTES, r10, CTX_TOK_BYTES_PTR
    mov     r10d, TOK_HT_SLOTS * TOK_HT_ENTRY
    TOK_SUB TOKH_OFF_HT, r10, CTX_HT_PTR

    ; --- tokenizer contents: every id < vocab, offsets start at 0 and never decrease ---
    mov     r10, [rbx + CTX_VOCAB_SIZE]
    mov     rsi, [rbx + CTX_B2T_PTR]
    xor     ecx, ecx
.b2t_lp:
    cmp     [rsi + rcx * 4], r10d
    jae     .bad
    inc     ecx
    cmp     ecx, 256
    jb      .b2t_lp
    mov     rsi, [rbx + CTX_TOK_OFFS_PTR]
    cmp     dword [rsi], 0
    jne     .bad
    xor     ecx, ecx
.off_lp:
    mov     eax, [rsi + rcx * 4]
    cmp     eax, [rsi + rcx * 4 + 4]
    ja      .bad
    inc     rcx
    cmp     rcx, r10
    jb      .off_lp
    mov     rsi, [rbx + CTX_HT_PTR]
    mov     ecx, TOK_HT_SLOTS
.ht_lp:
    cmp     dword [rsi + HT_RANK], HT_EMPTY_RANK
    je      .ht_next
    cmp     [rsi + HT_MERGED], r10d
    jae     .bad
    cmp     [rsi + HT_KEY], r10d        ; low half: right token of the pair
    jae     .bad
    cmp     [rsi + HT_KEY + 4], r10d    ; high half: left token
    jae     .bad
.ht_next:
    add     rsi, TOK_HT_ENTRY
    dec     ecx
    jnz     .ht_lp

    ; --- global tensors: token_embd Q4_K and output Q6_K (vocab x dim), output_norm F32 ---
    mov     r10, [rbx + CTX_DIM]
    mov     rcx, [r15 + H3_OFF_TOKEN_EMBD]
    CHECK_OFF rcx
    mov     r9d, [r15 + H3_TOKEN_EMBD_TYPE]
    cmp     r9d, GT_Q4_K                ; dequant_row_q4_k is the only embedding kernel
    jne     .bad
    mov     [rbx + CTX3_EMB_TYPE], r9
    EXPECT_ROW r9d, r10
    mov     [rbx + CTX3_EMB_ROW_BYTES], rax
    imul    rax, [rbx + CTX_VOCAB_SIZE]
    CHECK_EXTENT rcx, rax
    lea     rax, [r15 + rcx]
    mov     [rbx + CTX_EMB_PTR], rax

    mov     rcx, [r15 + H3_OFF_OUTPUT]
    CHECK_OFF rcx
    mov     r9d, [r15 + H3_OUTPUT_TYPE]
    cmp     r9d, GT_Q6_K                ; spec section 2
    jne     .bad
    mov     [rbx + CTX3_OUT_TYPE], r9
    EXPECT_ROW r9d, r10
    mov     [rbx + CTX3_OUT_ROW_BYTES], rax
    mov     [rbx + CTX3_OUT_DESC + TD_OFFSET], rcx
    mov     [rbx + CTX3_OUT_DESC + TD_TYPE], r9d
    mov     [rbx + CTX3_OUT_DESC + TD_ROW_BYTES], eax
    imul    rax, [rbx + CTX_VOCAB_SIZE]
    CHECK_EXTENT rcx, rax
    lea     rax, [r15 + rcx]
    mov     [rbx + CTX3_OUT_PTR], rax

    mov     rcx, [r15 + H3_OFF_OUTPUT_NORM]
    CHECK_OFF rcx
    lea     rax, [r10 * 4]
    CHECK_EXTENT rcx, rax
    lea     rax, [r15 + rcx]
    mov     [rbx + CTX_FINAL_NORM_PTR], rax

    ; --- per-slot K and total rows (spec section 2) ---
    mov     rax, [rbx + CTX_DIM]
    mov     rcx, [rbx + CTX_HEAD_DIM]
    mov     rdx, [rbx + CTX_Q_DIM]
    mov     rsi, [rbx + CTX_KV_DIM]
    mov     rdi, [rbx + CTX3_EXPERT_FF]
    mov     r9, [rbx + CTX3_N_EXPERTS]
    mov     r10, rdi
    imul    r10, r9                     ; expert_ff * n_experts
    mov     r11, rax
    imul    r11, r9                     ; dim * n_experts
    mov     r8d, 1
    SLOT T_ATTN_NORM,     rax, r8
    SLOT T_ATTN_Q,        rax, rdx
    SLOT T_ATTN_K,        rax, rsi
    SLOT T_ATTN_V,        rax, rsi
    SLOT T_ATTN_Q_NORM,   rcx, r8
    SLOT T_ATTN_K_NORM,   rcx, r8
    SLOT T_ATTN_OUTPUT,   rdx, rax
    SLOT T_FFN_NORM,      rax, r8
    SLOT T_FFN_GATE_INP,  rax, r9
    SLOT T_FFN_GATE_EXPS, rax, r10
    SLOT T_FFN_UP_EXPS,   rax, r10
    SLOT T_FFN_DOWN_EXPS, rdi, r11

    ; --- tensor table: every descriptor aligned, with the slot's type, the exact
    ;     row_bytes for its K, and rows * row_bytes inside the file ---
    mov     rcx, [r15 + H3_OFF_TENSOR_TABLE]
    CHECK_OFF rcx
    mov     rdi, [rbx + CTX_N_LAYERS]
    imul    rdi, rdi, TT_N_PER_LAYER    ; descriptor count
    mov     rax, rdi
    shl     rax, 4                      ; * TT_ENTRY
    CHECK_EXTENT rcx, rax
    lea     rsi, [r15 + rcx]
    mov     [rbx + CTX3_TT_PTR], rsi
    xor     r13d, r13d                  ; slot * 16
.tt_lp:
    mov     rcx, [rsi + TD_OFFSET]
    CHECK_OFF rcx
    mov     r9d, [rsi + TD_TYPE]
    mov     r11, [rsp + SLOT_TAB + r13] ; K of this slot
    EXPECT_ROW r9d, r11
    mov     r11, r13
    shr     r11, 4                      ; slot
    lea     r8, [rel slot_types]
    movzx   r11d, byte [r8 + r11]
    test    r11d, edx
    jz      .bad                        ; type not allowed in this slot
    mov     edx, [rsi + TD_ROW_BYTES]
    cmp     rax, rdx
    jne     .bad
    imul    rax, [rsp + SLOT_TAB + 8 + r13] ; rows * row_bytes
    CHECK_EXTENT rcx, rax
    add     r13, 16
    cmp     r13, TT_N_PER_LAYER * 16
    jb      .tt_next
    xor     r13d, r13d
.tt_next:
    add     rsi, TT_ENTRY
    dec     rdi
    jnz     .tt_lp

    xor     eax, eax
    jmp     .ret

.bad:
    mov     rdi, r15
    mov     rsi, r14
    call    sys_munmap
    lea     rdi, [rel g_ctx]
    xor     eax, eax
    mov     ecx, CTX3_SIZE
    rep stosb                           ; no half-filled g_ctx after a rejection
    mov     rax, ERR_HEADER
    jmp     .ret
.err_open_close:
    mov     rdi, r13
    call    sys_close
.err_open:
    mov     rax, ERR_OPEN
    jmp     .ret
.err_hdr_close:
    mov     rdi, r13
    call    sys_close
    mov     rax, ERR_HEADER
    jmp     .ret
.err_mmap:
    mov     rax, ERR_MMAP
.ret:
    add     rsp, INIT_FRAME
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

; Reserve %2 bytes (register or immediate) for the g_ctx pointer field %1 at the
; 64-byte aligned running offset rbp (relative until relocated).
%macro ALLOC 2
    add     rbp, 63
    and     rbp, -64
    mov     [rbx + %1], rbp
    add     rbp, %2
%endmacro

; ----------------------------------------------------------------------------
; int64 model3_alloc(uint64 ctx)
; rdi = context length in tokens (0 = max_seq_len of the header). Call after a
; successful model3_init. Sets CTX_MAX_SEQ, maps one anonymous arena with every
; activation buffer and the KV cache (f16 [layer][kv_head][pos][head_dim]), fills
; the CTX_BUF_* / CTX3_BUF_* pointers, the strides, CTX3_ATT_PACK and the RoPE
; inverse frequencies, and sets CTX3_DUMP_FD = -1. CTX_BUF_PROBS gets 2 * vocab
; floats (probabilities + candidate scratch of sample_logits). Returns 0 or ERR_MMAP.
; ----------------------------------------------------------------------------
model3_alloc:
    push    rbx
    push    rbp
    push    r12                         ; 3 pushes + ret = 32: aligned
    lea     rbx, [rel g_ctx]
    test    rdi, rdi
    jnz     .have_ctx
    mov     rdi, [rbx + CTX_MAX_SEQ]
.have_ctx:
    mov     [rbx + CTX_MAX_SEQ], rdi
    xor     ebp, ebp

    mov     rax, [rbx + CTX_DIM]
    shl     rax, 2
    ALLOC   CTX_BUF_X, rax
    ALLOC   CTX_BUF_XB, rax
    mov     rax, [rbx + CTX_Q_DIM]
    shl     rax, 2
    ALLOC   CTX_BUF_Q, rax
    ALLOC   CTX_BUF_ATT_OUT, rax
    mov     rax, [rbx + CTX_KV_DIM]
    shl     rax, 2
    ALLOC   CTX_BUF_K, rax
    ALLOC   CTX_BUF_V, rax
    mov     rax, [rbx + CTX_N_HEADS]
    imul    rax, [rbx + CTX_MAX_SEQ]
    shl     rax, 2
    ALLOC   CTX_BUF_ATT_SCR, rax        ; private scores per head
    mov     rax, [rbx + CTX_VOCAB_SIZE]
    shl     rax, 2
    ALLOC   CTX_BUF_LOGITS, rax
    shl     rax, 1                      ; sample_logits: f32 probs[vocab] + u32 scratch[vocab]
    ALLOC   CTX_BUF_PROBS, rax
    mov     rax, [rbx + CTX_HEAD_DIM]
    shl     rax, 2                      ; head_dim / 2 doubles
    ALLOC   CTX_BUF_INV_FREQ, rax
    shr     rax, 1                      ; head_dim / 2 floats
    ALLOC   CTX_BUF_COS, rax
    ALLOC   CTX_BUF_SIN, rax
    mov     rax, [rbx + CTX_DIM]
    cmp     rax, [rbx + CTX_Q_DIM]
    jae     .kmax
    mov     rax, [rbx + CTX_Q_DIM]
.kmax:
    shr     rax, 8
    imul    rax, rax, Q8K_BLOCK_BYTES
    ALLOC   CTX3_BUF_XQ8, rax
    mov     rax, [rbx + CTX3_N_EXPERTS]
    shl     rax, 2
    ALLOC   CTX3_BUF_ROUTER, rax
    mov     rax, [rbx + CTX3_N_EXP_USED]
    shl     rax, 3                      ; u32 idx + f32 w
    ALLOC   CTX3_BUF_SEL, rax
    mov     rax, [rbx + CTX3_N_EXP_USED]
    imul    rax, [rbx + CTX3_EXPERT_FF]
    shl     rax, 3                      ; gate + up, f32
    ALLOC   CTX3_BUF_GU, rax
    mov     rax, [rbx + CTX3_EXPERT_FF]
    shr     rax, 8
    imul    rax, rax, Q8K_BLOCK_BYTES
    mov     [rbx + CTX3_HQ_STRIDE], rax
    imul    rax, [rbx + CTX3_N_EXP_USED]
    ALLOC   CTX3_BUF_HQ, rax
    mov     rax, [rbx + CTX3_N_EXP_USED]
    imul    rax, [rbx + CTX_DIM]
    shl     rax, 2
    ALLOC   CTX3_BUF_Y, rax
    mov     rax, [rbx + CTX_MAX_SEQ]
    shl     rax, 2
    ALLOC   CTX3_TOKS, rax              ; token history: id of every cache position
    ALLOC   CTX3_BUF_JOB, JOB_SIZE
    mov     rax, [rbx + CTX_HEAD_DIM]
    add     rax, rax                    ; f16 cache: 2 bytes per value
    imul    rax, [rbx + CTX_MAX_SEQ]
    mov     [rbx + CTX3_KV_HEAD_STRIDE], rax
    imul    rax, [rbx + CTX_N_KV_HEADS]
    mov     [rbx + CTX3_KV_LAYER_STRIDE], rax
    imul    rax, [rbx + CTX_N_LAYERS]
    ALLOC   CTX_BUF_K_CACHE, rax
    ALLOC   CTX_BUF_V_CACHE, rax
    add     rbp, 4095
    and     rbp, -4096
    mov     [rbx + CTX_ARENA_SIZE], rbp

    mov     rdi, rbp
    call    sys_mmap_anon               ; zero-filled
    test    rax, rax
    js      .err
    mov     [rbx + CTX_ARENA_BASE], rax
    lea     rcx, [rel alloc_fields]
.rel_lp:
    movzx   edx, word [rcx]
    test    edx, edx
    jz      .rel_done
    add     [rbx + rdx], rax
    add     rcx, 2
    jmp     .rel_lp
.rel_done:
    mov     rax, [rbx + CTX_HEAD_DIM]
    vcvtsi2ss xmm0, xmm0, rax
    vsqrtss xmm0, xmm0, xmm0
    vmovss  xmm1, [rel f_one]
    vdivss  xmm1, xmm1, xmm0            ; 1 / sqrt(head_dim)
    mov     rax, [rbx + CTX_N_HEADS]
    xor     edx, edx
    div     qword [rbx + CTX_N_KV_HEADS]
    shl     rax, 32
    vmovd   ecx, xmm1
    or      rax, rcx
    mov     [rbx + CTX3_ATT_PACK], rax
    mov     qword [rbx + CTX3_DUMP_FD], -1
    mov     qword [rbx + CTX3_BATCH], 1

    mov     rdi, [rbx + CTX_BUF_INV_FREQ]
    mov     rsi, [rbx + CTX_HEAD_DIM]
    vmovss  xmm0, [rbx + CTX_ROPE_THETA]
    call    init_rope_freqs
    xor     eax, eax
    jmp     .ret
.err:
    mov     rax, ERR_MMAP
.ret:
    pop     r12
    pop     rbp
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; int64 model3_populate(void)
; Pre-faults the whole model mapping with madvise(MADV_POPULATE_READ), the madvise
; form of MAP_POPULATE (spec section 8), so generation does not page-fault on cold
; experts. Kernels without it (EINVAL, Linux < 5.14) fall back to MADV_WILLNEED.
; Call after a successful model3_init. Returns 0 or ERR_MMAP.
; ----------------------------------------------------------------------------
model3_populate:
    lea     rax, [rel g_ctx]
    mov     rdi, [rax + CTX_MMAP_BASE]
    mov     rsi, [rax + CTX_MMAP_SIZE]
    mov     edx, MADV_POPULATE_READ
    mov     eax, SYS_madvise
    syscall                             ; keeps rdi, rsi
    cmp     rax, -EINVAL
    jne     .chk
    mov     edx, MADV_WILLNEED
    mov     eax, SYS_madvise
    syscall
    xor     eax, eax
    ret
.chk:
    test    rax, rax
    jz      .ret
    mov     rax, ERR_MMAP
.ret:
    ret

section .rodata
; Allowed types per tensor-table slot (bit 1 = F32, 2 = Q4_K, 4 = Q6_K), spec section 2:
; norms and router F32; attn_v and ffn_down_exps Q4_K or Q6_K; other matrices Q4_K.
slot_types:   db 1, 2, 2, 6, 1, 1, 2, 1, 1, 2, 2, 6
align 2
; g_ctx fields that model3_alloc fills with arena offsets (relocated to pointers)
alloc_fields:
    dw CTX_BUF_X, CTX_BUF_XB, CTX_BUF_Q, CTX_BUF_ATT_OUT, CTX_BUF_K, CTX_BUF_V
    dw CTX_BUF_ATT_SCR, CTX_BUF_LOGITS, CTX_BUF_PROBS, CTX_BUF_INV_FREQ, CTX_BUF_COS, CTX_BUF_SIN
    dw CTX3_BUF_XQ8, CTX3_BUF_ROUTER, CTX3_BUF_SEL, CTX3_BUF_GU, CTX3_BUF_HQ
    dw CTX3_BUF_Y, CTX3_BUF_JOB, CTX_BUF_K_CACHE, CTX_BUF_V_CACHE
    dw CTX3_TOKS
    dw 0
align 4
f_one:        dd 1.0

section .bss
alignb 64
g_ctx: resb CTX3_SIZE
