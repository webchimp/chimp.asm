; ============================================================================
; matmul.asm — AVX2 + FMA f32 vector kernels (zero libc), from llm.asm (alesha-pro,
; MIT). The Q8_0 matmul / dequant / quantize kernels of the old Qwen3-0.6B engine
; (FAST_Q8) were removed with it; the K-quant kernels live in moe/kquants.asm.
;
; Functions:
;   dot_f32_avx2      : (const float *a, const float *b, uint64 n) -> xmm0
;   saxpy_f32_avx2    : (float *dst, const float *src, uint64 n, float alpha)
; ============================================================================

bits 64
default rel

section .text

global dot_f32_avx2
global saxpy_f32_avx2

; ----------------------------------------------------------------------------
; float dot_f32_avx2(const float *a, const float *b, uint64 n) -> xmm0
; rdi = a, rsi = b, rdx = n (multiple of 32, e.g. head_dim = 128)
; ----------------------------------------------------------------------------
dot_f32_avx2:
    vxorps  ymm0, ymm0, ymm0
    vxorps  ymm1, ymm1, ymm1
    vxorps  ymm2, ymm2, ymm2
    vxorps  ymm3, ymm3, ymm3
    shl     rdx, 2
    xor     eax, eax
.lp:
    cmp     rax, rdx
    jae     .red
    vmovups ymm4, [rdi + rax]
    vmovups ymm5, [rdi + rax + 32]
    vmovups ymm6, [rdi + rax + 64]
    vmovups ymm7, [rdi + rax + 96]
    vfmadd231ps ymm0, ymm4, [rsi + rax]
    vfmadd231ps ymm1, ymm5, [rsi + rax + 32]
    vfmadd231ps ymm2, ymm6, [rsi + rax + 64]
    vfmadd231ps ymm3, ymm7, [rsi + rax + 96]
    add     rax, 128
    jmp     .lp
.red:
    vaddps  ymm0, ymm0, ymm1
    vaddps  ymm2, ymm2, ymm3
    vaddps  ymm0, ymm0, ymm2
    vextractf128 xmm1, ymm0, 1
    vaddps  xmm0, xmm0, xmm1
    vhaddps xmm0, xmm0, xmm0
    vhaddps xmm0, xmm0, xmm0
    ret

; ----------------------------------------------------------------------------
; void saxpy_f32_avx2(float *dst, const float *src, uint64 n, float alpha)
; rdi = dst, rsi = src, rdx = n (multiple of 32, e.g. head_dim = 128), xmm0 = alpha
; dst[i] += alpha * src[i]
; ----------------------------------------------------------------------------
saxpy_f32_avx2:
    vbroadcastss ymm0, xmm0
    shl     rdx, 2
    xor     eax, eax
.lp:
    cmp     rax, rdx
    jae     .done
    vmovups ymm1, [rdi + rax]
    vmovups ymm2, [rdi + rax + 32]
    vmovups ymm3, [rdi + rax + 64]
    vmovups ymm4, [rdi + rax + 96]
    vfmadd231ps ymm1, ymm0, [rsi + rax]
    vfmadd231ps ymm2, ymm0, [rsi + rax + 32]
    vfmadd231ps ymm3, ymm0, [rsi + rax + 64]
    vfmadd231ps ymm4, ymm0, [rsi + rax + 96]
    vmovups [rdi + rax], ymm1
    vmovups [rdi + rax + 32], ymm2
    vmovups [rdi + rax + 64], ymm3
    vmovups [rdi + rax + 96], ymm4
    add     rax, 128
    jmp     .lp
.done:
    ret
