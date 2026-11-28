; ============================================================================
; router.asm — MoE router: softmax over the expert logits, top-k with ties to the
; lower index, optional renormalization (norm_topk_prob). Design spec section 5, step 8.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern softmax_avx2

section .text

global router_topk

; ----------------------------------------------------------------------------
; void router_topk(float *logits, uint64 n, uint64 k, uint32 *idx, float *w,
;                  uint64 normalize)
; rdi = router logits f32[n] (overwritten: softmax, then each chosen entry = -1.0),
; rsi = n (>= k), rdx = k, rcx = idx out u32[k], r8 = w out f32[k],
; r9 = non-zero to divide the k weights by their sum.
; idx[i] = i-th largest probability (strictly greater wins, so ties go to the lower
; index); w[i] = p[idx[i]] (/ sum_j p[idx[j]], summed in order i = 0..k-1).
; Precondition: all n logits are finite. NaN / inf are not checked: a NaN probability
; never compares greater, so with fewer than k non-NaN entries the scan re-picks index 0
; (already set to -1.0) and returns duplicate indices and w = -1.0 / NaN.
; ----------------------------------------------------------------------------
router_topk:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 8                      ; 48 + 8 + 8 (ret) = 64: aligned
    mov     rbx, rdi                    ; probs
    mov     r12, rsi                    ; n
    mov     r13, rdx                    ; k
    mov     r14, rcx                    ; idx
    mov     r15, r8                     ; w
    mov     rbp, r9                     ; normalize
    call    softmax_avx2                ; rdi = logits, rsi = n

    xor     r8d, r8d                    ; i
.sel_lp:
    cmp     r8, r13
    jae     .sel_done
    vmovss  xmm0, [rel f_neg_one]       ; best (chosen entries hold -1.0)
    xor     r9d, r9d                    ; best index
    xor     ecx, ecx                    ; j
.scan:
    vmovss  xmm1, [rbx + rcx * 4]
    vucomiss xmm1, xmm0
    jbe     .scan_next                  ; not strictly greater (or NaN)
    vmovaps xmm0, xmm1
    mov     r9, rcx
.scan_next:
    inc     rcx
    cmp     rcx, r12
    jb      .scan
    mov     [r14 + r8 * 4], r9d
    vmovss  [r15 + r8 * 4], xmm0
    mov     dword [rbx + r9 * 4], 0xBF800000    ; -1.0f: taken
    inc     r8
    jmp     .sel_lp
.sel_done:
    test    rbp, rbp
    jz      .done
    vxorps  xmm0, xmm0, xmm0
    xor     ecx, ecx
.sum_lp:
    cmp     rcx, r13
    jae     .div
    vaddss  xmm0, xmm0, [r15 + rcx * 4]
    inc     rcx
    jmp     .sum_lp
.div:
    xor     ecx, ecx
.div_lp:
    cmp     rcx, r13
    jae     .done
    vmovss  xmm1, [r15 + rcx * 4]
    vdivss  xmm1, xmm1, xmm0
    vmovss  [r15 + rcx * 4], xmm1
    inc     rcx
    jmp     .div_lp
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
align 4
f_neg_one:  dd -1.0
