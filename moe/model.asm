; ============================================================================
; model.asm — .asmbin v3 loader for the Qwen3-MoE engine (forward pass: plan 2)
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern sys_openat_ro
extern sys_close
extern sys_fstat
extern sys_munmap

section .text

global g_ctx
global model3_init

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

; Absolute pointer in %1 must point inside the mapping. Clobbers r8.
%macro CHECK_PTR 1
    mov     r8, %1
    sub     r8, r15
    cmp     r8, r14
    jae     .bad
%endmacro

; Type in 32-bit register %1 must be Q4_K or Q6_K.
%macro CHECK_QTYPE 1
    cmp     %1, GT_Q4_K
    je      %%ok
    cmp     %1, GT_Q6_K
    jne     .bad
%%ok:
%endmacro

; ----------------------------------------------------------------------------
; int64 model3_init(const char *path, uint64 flags)
; rdi = path, rsi = flags (bit 0: MAP_POPULATE)
; Returns 0, ERR_OPEN, ERR_HEADER or ERR_MMAP.
; ----------------------------------------------------------------------------
model3_init:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, STAT_SIZE + 8          ; 6 pushes (48) + 152 + 8 (ret) = 208

    lea     rbx, [rel g_ctx]
    mov     r12, rsi                    ; flags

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

    ; mmap(NULL, size, PROT_READ, MAP_PRIVATE [| MAP_POPULATE], fd, 0)
    xor     edi, edi
    mov     rsi, r14
    mov     edx, PROT_READ
    mov     r10d, MAP_PRIVATE
    test    r12, 1
    jz      .map
    or      r10d, MAP_POPULATE
.map:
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

    ; --- sanity limits ---
    mov     rax, [rbx + CTX_N_LAYERS]
    test    rax, rax
    jz      .bad
    cmp     rax, MAX_LAYERS
    ja      .bad
    cmp     qword [rbx + CTX_DIM], 0
    je      .bad
    cmp     qword [rbx + CTX_VOCAB_SIZE], 0
    je      .bad
    mov     rax, [rbx + CTX3_N_EXP_USED]
    test    rax, rax
    jz      .bad
    cmp     rax, MAX_EXPERTS_USED
    ja      .bad
    cmp     rax, [rbx + CTX3_N_EXPERTS]
    ja      .bad

    mov     rax, [rbx + CTX_N_HEADS]
    imul    rax, [rbx + CTX_HEAD_DIM]
    mov     [rbx + CTX_Q_DIM], rax
    mov     rax, [rbx + CTX_N_KV_HEADS]
    imul    rax, [rbx + CTX_HEAD_DIM]
    mov     [rbx + CTX_KV_DIM], rax

    ; --- tokenizer sub-section pointers ---
    mov     rcx, [r15 + H3_OFF_TOKENIZER]
    CHECK_OFF rcx
    lea     rdx, [r15 + rcx]
    mov     rax, [rdx + TOKH_OFF_B2T]
    add     rax, rdx
    CHECK_PTR rax
    mov     [rbx + CTX_B2T_PTR], rax
    mov     rax, [rdx + TOKH_OFF_OFFSETS]
    add     rax, rdx
    CHECK_PTR rax
    mov     [rbx + CTX_TOK_OFFS_PTR], rax
    mov     rax, [rdx + TOKH_OFF_BYTES]
    add     rax, rdx
    CHECK_PTR rax
    mov     [rbx + CTX_TOK_BYTES_PTR], rax
    mov     rax, [rdx + TOKH_OFF_HT]
    add     rax, rdx
    CHECK_PTR rax
    mov     [rbx + CTX_HT_PTR], rax

    ; --- global tensors ---
    mov     rcx, [r15 + H3_OFF_TOKEN_EMBD]
    CHECK_OFF rcx
    lea     rax, [r15 + rcx]
    mov     [rbx + CTX_EMB_PTR], rax
    mov     eax, [r15 + H3_TOKEN_EMBD_TYPE]
    CHECK_QTYPE eax
    mov     [rbx + CTX3_EMB_TYPE], rax

    mov     rcx, [r15 + H3_OFF_OUTPUT]
    CHECK_OFF rcx
    lea     rax, [r15 + rcx]
    mov     [rbx + CTX3_OUT_PTR], rax
    mov     eax, [r15 + H3_OUTPUT_TYPE]
    CHECK_QTYPE eax
    mov     [rbx + CTX3_OUT_TYPE], rax

    mov     rcx, [r15 + H3_OFF_OUTPUT_NORM]
    CHECK_OFF rcx
    lea     rax, [r15 + rcx]
    mov     [rbx + CTX_FINAL_NORM_PTR], rax

    ; --- tensor table: every descriptor aligned, in bounds, with a known type ---
    mov     rcx, [r15 + H3_OFF_TENSOR_TABLE]
    CHECK_OFF rcx
    mov     rdi, [rbx + CTX_N_LAYERS]
    imul    rdi, rdi, TT_N_PER_LAYER    ; descriptor count
    mov     rax, rdi
    shl     rax, 4                      ; * TT_ENTRY
    add     rax, rcx
    cmp     rax, r14
    ja      .bad
    lea     rsi, [r15 + rcx]
    mov     [rbx + CTX3_TT_PTR], rsi
.tt_lp:
    mov     rcx, [rsi + TD_OFFSET]
    CHECK_OFF rcx
    mov     eax, [rsi + TD_ROW_BYTES]
    add     rax, rcx
    cmp     rax, r14
    ja      .bad
    mov     eax, [rsi + TD_TYPE]
    test    eax, eax                    ; GT_F32
    jz      .tt_next
    CHECK_QTYPE eax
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
    mov     qword [rbx + CTX_MMAP_BASE], 0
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
    add     rsp, STAT_SIZE + 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

section .bss
alignb 64
g_ctx: resb CTX3_SIZE
