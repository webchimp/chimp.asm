; ============================================================================
; kquants.asm — K-quant kernels for AVX2 + FMA + F16C (zero libc)
;
; Ports of the llama.cpp ggml-quants.c algorithms (MIT). Block layouts:
;   Q8_K (292 B): d f32 | qs[256] int8 | bsums[16] int16 (sum of each 16 qs)
;   Q4_K (144 B): d f16 | dmin f16 | scales[12] (6-bit scale+min x 8) | qs[128]
;   Q6_K (210 B): ql[128] | qh[64] | scales[16] int8 | d f16
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern dot_f32_avx2

section .text

global quantize_q8_k
global dequant_row_q4_k
global dot_q4_k_q8_k
global dot_q6_k_q8_k
global matmul_kq_range
global gemv_f32_range

; Horizontal sum of ymm%1 into the low float of xmm%1. Clobbers xmm%2.
%macro HSUM_PS 2
    vextractf128 xmm%2, ymm%1, 1
    vaddps  xmm%1, xmm%1, xmm%2
    vmovhlps xmm%2, xmm%2, xmm%1
    vaddps  xmm%1, xmm%1, xmm%2
    vmovshdup xmm%2, xmm%1
    vaddss  xmm%1, xmm%1, xmm%2
%endmacro

; ----------------------------------------------------------------------------
; void quantize_q8_k(const float *x, void *out, uint64 K)
; rdi = x, rsi = out, rdx = K (multiple of 256)
; Bit-exact with quantize_row_q8_K_ref: iscale = -127/max (max = first value with
; the largest |x|), q = min(127, rint(iscale*x)), d = 1/iscale. All-zero blocks
; get d = 0, qs = 0, bsums = 0.
; ----------------------------------------------------------------------------
quantize_q8_k:
    shr     rdx, 8                      ; number of blocks
    jz      .done
    vmovss  xmm5, [rel f_absmask]
    vpbroadcastd ymm8, [rel i_127]
.blk:
    ; --- pass 1: amax and the signed value that attains it (first occurrence) ---
    vxorps  xmm0, xmm0, xmm0            ; amax
    vxorps  xmm1, xmm1, xmm1            ; max (signed)
    xor     ecx, ecx
.amax_lp:
    vmovss  xmm2, [rdi + rcx*4]
    vandps  xmm3, xmm2, xmm5
    vucomiss xmm3, xmm0
    jbe     .amax_next                  ; not strictly greater (or NaN)
    vmovaps xmm0, xmm3
    vmovaps xmm1, xmm2
.amax_next:
    inc     ecx
    cmp     ecx, QK_K
    jb      .amax_lp

    vxorps  xmm2, xmm2, xmm2
    vucomiss xmm0, xmm2
    jne     .nonzero
    ; --- all-zero block ---
    mov     dword [rsi], 0
    vpxor   xmm2, xmm2, xmm2
    xor     ecx, ecx
.zero_lp:
    vmovdqu [rsi + Q8K_QS + rcx], ymm2
    add     ecx, 32
    cmp     ecx, Q8K_BLOCK_BYTES - Q8K_QS
    jb      .zero_lp
    jmp     .next_blk

.nonzero:
    vmovss  xmm3, [rel f_neg127]
    vdivss  xmm3, xmm3, xmm1            ; iscale = -127 / max
    vmovss  xmm4, [rel f_one]
    vdivss  xmm4, xmm4, xmm3            ; d = 1 / iscale
    vmovss  [rsi], xmm4
    vbroadcastss ymm3, xmm3

    ; --- pass 2: q = min(127, rint(iscale * x)), 8 at a time ---
    xor     ecx, ecx
.q_lp:
    vmulps  ymm2, ymm3, [rdi + rcx*4]
    vcvtps2dq ymm2, ymm2                ; round to nearest even (default MXCSR)
    vpminsd ymm2, ymm2, ymm8
    vextracti128 xmm4, ymm2, 1
    vpackssdw xmm2, xmm2, xmm4          ; 8 x int16
    vpacksswb xmm2, xmm2, xmm2          ; 8 x int8 in the low qword
    vmovq   [rsi + Q8K_QS + rcx], xmm2
    add     ecx, 8
    cmp     ecx, QK_K
    jb      .q_lp

    ; --- bsums[16] ---
    lea     r8, [rsi + Q8K_QS]
    xor     ecx, ecx
.bs_lp:
    vpmovsxbw ymm2, [r8]                ; 16 int8 -> 16 int16
    vextracti128 xmm4, ymm2, 1
    vpaddw  xmm2, xmm2, xmm4            ; 8 int16
    vpmaddwd xmm2, xmm2, [rel w_ones8]  ; 4 int32
    vpshufd xmm4, xmm2, 0x4E
    vpaddd  xmm2, xmm2, xmm4
    vpshufd xmm4, xmm2, 0xB1
    vpaddd  xmm2, xmm2, xmm4
    vmovd   eax, xmm2
    mov     [rsi + Q8K_BSUMS + rcx*2], ax
    add     r8, 16
    inc     ecx
    cmp     ecx, 16
    jb      .bs_lp

.next_blk:
    add     rdi, QK_K * 4
    add     rsi, Q8K_BLOCK_BYTES
    dec     rdx
    jnz     .blk
.done:
    vzeroupper
    ret

; ---- Stubs: replaced by Tasks 7–10 ------------------------------------------
dequant_row_q4_k:
    ret

dot_q4_k_q8_k:
    vmovss  xmm0, [rel f_nan]
    ret

dot_q6_k_q8_k:
    vmovss  xmm0, [rel f_nan]
    ret

matmul_kq_range:
    ret

gemv_f32_range:
    ret

section .rodata
align 32
w_ones8:   times 8 dw 1
f_neg127:  dd -127.0
f_one:     dd 1.0
f_absmask: dd 0x7FFFFFFF
f_nan:     dd 0x7FC00000
i_127:     dd 127
i_15:      dd 15
w_one:     dw 1
b_0f:      db 0x0F
b_03:      db 0x03
b_0c:      db 0x0C
b_30:      db 0x30
b_c0:      db 0xC0
