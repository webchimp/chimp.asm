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
; Unpack the 12 packed scale bytes of a Q4_K block at %1 (register) into
; [rsp+0..7] = scales[0..7] and [rsp+8..15] = mins[0..7] (llama.cpp utmp trick).
; Clobbers eax, ecx, r8d, r9d, r10d, r11d.
; ----------------------------------------------------------------------------
%macro Q4K_UNPACK_SCALES 1
    mov     eax, [%1 + 4]               ; u0
    mov     ecx, [%1 + 8]               ; u1
    mov     r8d, [%1 + 12]              ; u2
    mov     r9d, r8d                    ; u3 = ((u2 >> 4) & 0x0f0f0f0f) | (((u1 >> 6) & 0x03030303) << 4)
    shr     r9d, 4
    and     r9d, 0x0F0F0F0F
    mov     r10d, ecx
    shr     r10d, 6
    and     r10d, 0x03030303
    shl     r10d, 4
    or      r9d, r10d
    mov     r11d, ecx                   ; uaux = u1 & 0x3f3f3f3f
    and     r11d, 0x3F3F3F3F
    mov     ecx, r8d                    ; u1 = (u2 & 0x0f0f0f0f) | (((u0 >> 6) & 0x03030303) << 4)
    and     ecx, 0x0F0F0F0F
    mov     r10d, eax
    shr     r10d, 6
    and     r10d, 0x03030303
    shl     r10d, 4
    or      ecx, r10d
    and     eax, 0x3F3F3F3F             ; u0 &= 0x3f3f3f3f
    mov     [rsp + 0], eax              ; scales[0..3]
    mov     [rsp + 4], ecx              ; scales[4..7]
    mov     [rsp + 8], r11d             ; mins[0..3]
    mov     [rsp + 12], r9d             ; mins[4..7]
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

; ---- K-quant kernels: dequant_row_q4_k, dot_q4_k_q8_k, dot_q6_k_q8_k,
;      matmul_kq_range, gemv_f32_range ----
dequant_row_q4_k:
    sub     rsp, 24                     ; scales/mins scratch
    shr     rdx, 8
    jz      .done
    vpbroadcastd ymm15, [rel i_15]
.blk:
    movzx   eax, word [rdi]
    vmovd   xmm0, eax
    vcvtph2ps xmm0, xmm0                ; d
    movzx   eax, word [rdi + 2]
    vmovd   xmm1, eax
    vcvtph2ps xmm1, xmm1                ; dmin
    Q4K_UNPACK_SCALES rdi

    lea     r8, [rdi + 16]              ; qs
    xor     ecx, ecx                    ; chunk c = 0..3 (64 values each)
.chunk:
    movzx   eax, byte [rsp + rcx*2]
    vcvtsi2ss xmm2, xmm2, eax
    vmulss  xmm2, xmm2, xmm0            ; d1 = d * sc[2c]
    movzx   eax, byte [rsp + 8 + rcx*2]
    vcvtsi2ss xmm3, xmm3, eax
    vmulss  xmm3, xmm3, xmm1            ; m1 = dmin * m[2c]
    movzx   eax, byte [rsp + 1 + rcx*2]
    vcvtsi2ss xmm4, xmm4, eax
    vmulss  xmm4, xmm4, xmm0            ; d2 = d * sc[2c+1]
    movzx   eax, byte [rsp + 9 + rcx*2]
    vcvtsi2ss xmm5, xmm5, eax
    vmulss  xmm5, xmm5, xmm1            ; m2 = dmin * m[2c+1]
    vbroadcastss ymm2, xmm2
    vbroadcastss ymm3, xmm3
    vbroadcastss ymm4, xmm4
    vbroadcastss ymm5, xmm5
    xor     r9d, r9d
.l_lp:
    vpmovzxbd ymm6, [r8 + r9]           ; 8 bytes -> 8 dwords
    vpand   ymm7, ymm6, ymm15           ; low nibble
    vpsrld  ymm6, ymm6, 4               ; high nibble
    vcvtdq2ps ymm7, ymm7
    vcvtdq2ps ymm6, ymm6
    vmulps  ymm7, ymm7, ymm2
    vsubps  ymm7, ymm7, ymm3
    vmulps  ymm6, ymm6, ymm4
    vsubps  ymm6, ymm6, ymm5
    vmovups [rsi + r9*4], ymm7          ; out[64c + l]
    vmovups [rsi + 128 + r9*4], ymm6    ; out[64c + 32 + l]
    add     r9d, 8
    cmp     r9d, 32
    jb      .l_lp
    add     r8, 32
    add     rsi, 256                    ; 64 floats
    inc     ecx
    cmp     ecx, 4
    jb      .chunk

    add     rdi, Q4K_BLOCK_BYTES
    dec     rdx
    jnz     .blk
.done:
    add     rsp, 24
    vzeroupper
    ret

; ----------------------------------------------------------------------------
; float dot_q4_k_q8_k(const void *w, const void *xq, uint64 K) -> xmm0
; rdi = Q4_K row, rsi = Q8_K activations, rdx = K
; Per block: sum = d*dy * sum_j sc[j]*<q4_j, q8_j>  -  dmin*dy * sum_j m[j]*bsum32_j
; The integer parts are exact; float accumulation is lane-wise (8 lanes).
; ----------------------------------------------------------------------------
dot_q4_k_q8_k:
    sub     rsp, 24
    shr     rdx, 8
    vxorps  ymm14, ymm14, ymm14         ; acc (scale part)
    vxorps  ymm13, ymm13, ymm13         ; acc (min part)
    jz      .fin                        ; K = 0 (ZF from shr; vxorps keeps flags)
    vpbroadcastb ymm15, [rel b_0f]
    vpbroadcastw ymm12, [rel w_one]
.blk:
    vmovss  xmm11, [rsi]                ; dy
    movzx   eax, word [rdi]
    vmovd   xmm0, eax
    vcvtph2ps xmm0, xmm0
    vmulss  xmm0, xmm0, xmm11           ; d = f16(w.d) * x.d
    movzx   eax, word [rdi + 2]
    vmovd   xmm1, eax
    vcvtph2ps xmm1, xmm1
    vmulss  xmm1, xmm1, xmm11           ; dmin = f16(w.dmin) * x.d
    vbroadcastss ymm0, xmm0
    vbroadcastss ymm1, xmm1
    Q4K_UNPACK_SCALES rdi

    ; --- mins: (bsums[2j] + bsums[2j+1]) * m[j], j = 0..7 ---
    vmovdqu ymm2, [rsi + Q8K_BSUMS]
    vpmaddwd ymm2, ymm2, ymm12          ; 8 x int32 pair sums
    vpmovzxbd ymm3, [rsp + 8]           ; mins[0..7]
    vpmulld ymm2, ymm2, ymm3
    vcvtdq2ps ymm2, ymm2
    vfmadd231ps ymm13, ymm1, ymm2

    ; --- scales: 4 chunks of 64 values (low nibbles -> sc[2c], high -> sc[2c+1]) ---
    vpxor   ymm4, ymm4, ymm4            ; int32 sums
    lea     r8, [rdi + 16]              ; qs
    lea     r9, [rsi + Q8K_QS]          ; q8
    xor     ecx, ecx
.chunk:
    movzx   eax, byte [rsp + rcx*2]
    vmovd   xmm5, eax
    vpbroadcastw ymm5, xmm5
    movzx   eax, byte [rsp + 1 + rcx*2]
    vmovd   xmm6, eax
    vpbroadcastw ymm6, xmm6
    vmovdqu ymm7, [r8]
    vpsrlw  ymm8, ymm7, 4
    vpand   ymm7, ymm7, ymm15
    vpand   ymm8, ymm8, ymm15
    vpmaddubsw ymm7, ymm7, [r9]         ; u8 nibble x s8 -> int16 pairs
    vpmaddubsw ymm8, ymm8, [r9 + 32]
    vpmaddwd ymm7, ymm7, ymm5           ; * sc, pair-summed -> int32
    vpmaddwd ymm8, ymm8, ymm6
    vpaddd  ymm4, ymm4, ymm7
    vpaddd  ymm4, ymm4, ymm8
    add     r8, 32
    add     r9, 64
    inc     ecx
    cmp     ecx, 4
    jb      .chunk
    vcvtdq2ps ymm4, ymm4
    vfmadd231ps ymm14, ymm0, ymm4

    add     rdi, Q4K_BLOCK_BYTES
    add     rsi, Q8K_BLOCK_BYTES
    dec     rdx
    jnz     .blk
.fin:
    vsubps  ymm14, ymm14, ymm13
    HSUM_PS 14, 13
    vmovaps xmm0, xmm14
    add     rsp, 24
    vzeroupper
    ret

; Build ymm%1 = [8 x int16 scales[%3]] (low lane) | [8 x int16 scales[%3+1]] (high lane)
; from the signed int8 scales at r11. Clobbers eax and xmm%2.
%macro Q6K_SCALE_PAIR 3
    movsx   eax, byte [r11 + %3]
    vmovd   xmm%1, eax
    vpbroadcastw xmm%1, xmm%1
    movsx   eax, byte [r11 + %3 + 1]
    vmovd   xmm%2, eax
    vpbroadcastw xmm%2, xmm%2
    vinserti128 ymm%1, ymm%1, xmm%2, 1
%endmacro

; ----------------------------------------------------------------------------
; float dot_q6_k_q8_k(const void *w, const void *xq, uint64 K) -> xmm0
; rdi = Q6_K row, rsi = Q8_K activations, rdx = K
; q6 in 0..63; the "-32" offset is applied as 32 * sum_k sc[k] * bsums[k].
; Sub-block k (16 values) uses scales[k]; each ymm of 32 values spans two of them.
; ----------------------------------------------------------------------------
dot_q6_k_q8_k:
    shr     rdx, 8
    vxorps  ymm14, ymm14, ymm14         ; acc
    jz      .fin                        ; K = 0 (ZF from shr; vxorps keeps flags)
    vpbroadcastb ymm15, [rel b_0f]
    vpbroadcastb ymm13, [rel b_03]
    vpbroadcastb ymm12, [rel b_0c]
    vpbroadcastb ymm11, [rel b_30]
    vpbroadcastb ymm10, [rel b_c0]
.blk:
    movzx   eax, word [rdi + 208]
    vmovd   xmm0, eax
    vcvtph2ps xmm0, xmm0
    vmulss  xmm0, xmm0, [rsi]           ; d = f16(w.d) * x.d
    vbroadcastss ymm0, xmm0

    ; sumi = -32 * sum_k sc[k] * bsums[k]
    vpmovsxbw ymm1, [rdi + 192]         ; 16 scales -> int16
    vpmaddwd ymm1, ymm1, [rsi + Q8K_BSUMS]
    vpslld  ymm1, ymm1, 5
    vpxor   ymm9, ymm9, ymm9
    vpsubd  ymm9, ymm9, ymm1

    mov     r8, rdi                     ; ql
    lea     r10, [rdi + 128]            ; qh
    lea     r11, [rdi + 192]            ; scales
    lea     r9, [rsi + Q8K_QS]          ; q8
    xor     ecx, ecx                    ; half n = 0, 1 (128 values each)
.half:
    vmovdqu ymm3, [r8]                  ; ql[0..31]
    vmovdqu ymm4, [r8 + 32]             ; ql[32..63]
    vmovdqu ymm5, [r10]                 ; qh[0..31]

    vpand   ymm6, ymm5, ymm13           ; q6_0 = (ql0 & 15) | ((qh & 0x03) << 4)
    vpsllw  ymm6, ymm6, 4
    vpand   ymm7, ymm3, ymm15
    vpor    ymm6, ymm6, ymm7

    vpand   ymm7, ymm5, ymm12           ; q6_1 = (ql1 & 15) | ((qh & 0x0C) << 2)
    vpsllw  ymm7, ymm7, 2
    vpand   ymm8, ymm4, ymm15
    vpor    ymm7, ymm7, ymm8

    vpsrlw  ymm8, ymm3, 4               ; q6_2 = ((ql0 >> 4) & 15) | (qh & 0x30)
    vpand   ymm8, ymm8, ymm15
    vpand   ymm3, ymm5, ymm11
    vpor    ymm8, ymm8, ymm3

    vpsrlw  ymm4, ymm4, 4               ; q6_3 = ((ql1 >> 4) & 15) | ((qh & 0xC0) >> 2)
    vpand   ymm4, ymm4, ymm15
    vpand   ymm5, ymm5, ymm10
    vpsrlw  ymm5, ymm5, 2
    vpor    ymm4, ymm4, ymm5

    vpmaddubsw ymm6, ymm6, [r9]         ; values   0..31  of this half
    vpmaddubsw ymm7, ymm7, [r9 + 32]    ; values  32..63
    vpmaddubsw ymm8, ymm8, [r9 + 64]    ; values  64..95
    vpmaddubsw ymm4, ymm4, [r9 + 96]    ; values  96..127

    Q6K_SCALE_PAIR 1, 2, 0
    vpmaddwd ymm6, ymm6, ymm1
    vpaddd  ymm9, ymm9, ymm6
    Q6K_SCALE_PAIR 1, 2, 2
    vpmaddwd ymm7, ymm7, ymm1
    vpaddd  ymm9, ymm9, ymm7
    Q6K_SCALE_PAIR 1, 2, 4
    vpmaddwd ymm8, ymm8, ymm1
    vpaddd  ymm9, ymm9, ymm8
    Q6K_SCALE_PAIR 1, 2, 6
    vpmaddwd ymm4, ymm4, ymm1
    vpaddd  ymm9, ymm9, ymm4

    add     r8, 64
    add     r10, 32
    add     r11, 8
    add     r9, 128
    inc     ecx
    cmp     ecx, 2
    jb      .half

    vcvtdq2ps ymm9, ymm9
    vfmadd231ps ymm14, ymm0, ymm9
    add     rdi, Q6K_BLOCK_BYTES
    add     rsi, Q8K_BLOCK_BYTES
    dec     rdx
    jnz     .blk
.fin:
    HSUM_PS 14, 1
    vmovaps xmm0, xmm14
    vzeroupper
    ret

; ----------------------------------------------------------------------------
; void matmul_kq_range(const void *W, uint32 type, uint32 row_bytes, const void *xq,
;                      float *out, uint64 K, uint64 r0, uint64 r1)
; rdi = W, esi = type, edx = row_bytes, rcx = xq, r8 = out, r9 = K,
; [rsp+8] = r0, [rsp+16] = r1 (at entry; 7th/8th args on the stack).
; Computes rows r in [r0, r1): out[r] = dot(W + r*row_bytes, xq, K).
;   - W is the base of the WHOLE matrix (row 0), not of row r0.
;   - out is absolute: results go to out[r], not out[r - r0].
;   - rows outside [r0, r1) are never touched; r0 == r1 writes nothing.
;   - unknown type: out[r] = NaN for r in [r0, r1).
; Contract used to split rows among threads.
; ----------------------------------------------------------------------------
matmul_kq_range:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 24                     ; [rsp] = K, [rsp+8] = dot fn; keeps 16B alignment
    mov     r12, [rsp + 80]             ; r0  (24 + 48 + 8)
    mov     r13, [rsp + 88]             ; r1
    mov     r14, rdi                    ; W
    mov     ebp, edx                    ; row_bytes
    mov     r15, rcx                    ; xq
    mov     rbx, r8                     ; out
    mov     [rsp], r9                   ; K

    lea     rax, [rel dot_q4_k_q8_k]
    cmp     esi, GT_Q4_K
    je      .have_fn
    lea     rax, [rel dot_q6_k_q8_k]
    cmp     esi, GT_Q6_K
    je      .have_fn
    ; unknown type: fill with NaN
    mov     eax, [rel f_nan]
.nan_lp:
    cmp     r12, r13
    jae     .done
    mov     [rbx + r12*4], eax
    inc     r12
    jmp     .nan_lp

.have_fn:
    mov     [rsp + 8], rax
.row_lp:
    cmp     r12, r13
    jae     .done
    mov     rdi, r12
    imul    rdi, rbp
    add     rdi, r14                    ; row pointer
    lea     rax, [rdi + rbp]
    prefetcht0 [rax]                    ; next row (never faults)
    prefetcht0 [rax + 64]
    mov     rsi, r15
    mov     rdx, [rsp]
    call    [rsp + 8]
    vmovss  [rbx + r12*4], xmm0
    inc     r12
    jmp     .row_lp
.done:
    add     rsp, 24
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    ret

; ----------------------------------------------------------------------------
; void gemv_f32_range(const float *W, const float *x, float *out, uint64 K,
;                     uint64 r0, uint64 r1)
; rdi = W, rsi = x, rdx = out, rcx = K (multiple of 32), r8 = r0, r9 = r1
; out[r] = dot(W + r*K, x) -- used for the F32 MoE router.
; ----------------------------------------------------------------------------
gemv_f32_range:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 8
    mov     r14, rdi
    mov     r15, rsi
    mov     rbx, rdx
    mov     rbp, rcx
    mov     r12, r8
    mov     r13, r9
.lp:
    cmp     r12, r13
    jae     .done
    mov     rdi, r12
    imul    rdi, rbp
    lea     rdi, [r14 + rdi*4]
    mov     rsi, r15
    mov     rdx, rbp
    call    dot_f32_avx2
    vmovss  [rbx + r12*4], xmm0
    inc     r12
    jmp     .lp
.done:
    add     rsp, 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    vzeroupper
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
