; ============================================================================
; attn.asm — attention pieces of the forward pass (design spec section 5, steps 2.3-2.5)
;   gqa_attn_range : from shared/transformer.asm of llm.asm (alesha-pro, MIT; that file
;                    left this repo with the old engine), reading the f16 cache
;   qk_norm_rope   : per-head RMSNorm of q and k, then NeoX RoPE
;   kv_store       : k, v of this token into the f16 cache [layer][kv_head][pos][head_dim]
;   f16_store_row, dot_f32_f16, saxpy_f16 : the f32 <-> f16 (F16C) kernels of the cache
; All read the model dims and buffers from g_ctx (CTX_* of constants.inc).
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern softmax_avx2
extern rmsnorm_avx2
extern rope_apply_avx2

section .text

global gqa_attn_range
global qk_norm_rope
global kv_store
global f16_store_row
global dot_f32_f16
global saxpy_f16

; ----------------------------------------------------------------------------
; void f16_store_row(uint16 *dst, const float *src, uint64 n)
; rdi = dst (n f16), rsi = src (n f32), rdx = n (multiple of 8). Round to nearest
; even (vcvtps2ph imm 0), like numpy's astype(np.float16).
; ----------------------------------------------------------------------------
f16_store_row:
    xor     eax, eax
.lp:
    cmp     rax, rdx
    jae     .done
    vmovups ymm0, [rsi + rax * 4]
    vcvtps2ph [rdi + rax * 2], ymm0, 0
    add     rax, 8
    jmp     .lp
.done:
    vzeroupper
    ret

; ----------------------------------------------------------------------------
; float dot_f32_f16(const float *a, const uint16 *b, uint64 n) -> xmm0
; rdi = a (f32), rsi = b (f16), rdx = n (multiple of 32, e.g. head_dim = 128).
; Same four 8-lane accumulators and reduction order as dot_f32_avx2.
; ----------------------------------------------------------------------------
dot_f32_f16:
    vxorps  ymm0, ymm0, ymm0
    vxorps  ymm1, ymm1, ymm1
    vxorps  ymm2, ymm2, ymm2
    vxorps  ymm3, ymm3, ymm3
    xor     eax, eax
.lp:
    cmp     rax, rdx
    jae     .red
    vcvtph2ps ymm4, [rsi + rax * 2]
    vcvtph2ps ymm5, [rsi + rax * 2 + 16]
    vcvtph2ps ymm6, [rsi + rax * 2 + 32]
    vcvtph2ps ymm7, [rsi + rax * 2 + 48]
    vfmadd231ps ymm0, ymm4, [rdi + rax * 4]
    vfmadd231ps ymm1, ymm5, [rdi + rax * 4 + 32]
    vfmadd231ps ymm2, ymm6, [rdi + rax * 4 + 64]
    vfmadd231ps ymm3, ymm7, [rdi + rax * 4 + 96]
    add     rax, 32
    jmp     .lp
.red:
    vaddps  ymm0, ymm0, ymm1
    vaddps  ymm2, ymm2, ymm3
    vaddps  ymm0, ymm0, ymm2
    vextractf128 xmm1, ymm0, 1
    vaddps  xmm0, xmm0, xmm1
    vhaddps xmm0, xmm0, xmm0
    vhaddps xmm0, xmm0, xmm0
    vzeroupper
    ret

; ----------------------------------------------------------------------------
; void saxpy_f16(float *dst, const uint16 *src, uint64 n, float alpha)
; rdi = dst (f32), rsi = src (f16), rdx = n (multiple of 32), xmm0 = alpha
; dst[i] += alpha * src[i], one FMA per element as saxpy_f32_avx2.
; ----------------------------------------------------------------------------
saxpy_f16:
    vbroadcastss ymm0, xmm0
    xor     eax, eax
.lp:
    cmp     rax, rdx
    jae     .done
    vcvtph2ps ymm5, [rsi + rax * 2]
    vcvtph2ps ymm6, [rsi + rax * 2 + 16]
    vcvtph2ps ymm7, [rsi + rax * 2 + 32]
    vcvtph2ps ymm8, [rsi + rax * 2 + 48]
    vmovups ymm1, [rdi + rax * 4]
    vmovups ymm2, [rdi + rax * 4 + 32]
    vmovups ymm3, [rdi + rax * 4 + 64]
    vmovups ymm4, [rdi + rax * 4 + 96]
    vfmadd231ps ymm1, ymm0, ymm5
    vfmadd231ps ymm2, ymm0, ymm6
    vfmadd231ps ymm3, ymm0, ymm7
    vfmadd231ps ymm4, ymm0, ymm8
    vmovups [rdi + rax * 4], ymm1
    vmovups [rdi + rax * 4 + 32], ymm2
    vmovups [rdi + rax * 4 + 64], ymm3
    vmovups [rdi + rax * 4 + 96], ymm4
    add     rax, 32
    jmp     .lp
.done:
    vzeroupper
    ret

; ----------------------------------------------------------------------------
; void gqa_attn_range(uint64 layer_kv_base, uint64 pos, uint64 scale_gqa_packed,
;                     uint64 h0, uint64 h1)
; rdi = layer_kv_base, rsi = pos, rdx = (gqa_ratio << 32) | att_scale_bits,
; rcx = h0, r8 = h1
; Thread-safe parallel GQA attention over the contiguous f16 cache[l, kv_h, pos, hd]
; (head stride CTX3_KV_HEAD_STRIDE, set by model3_alloc; CTX_MAX_SEQ must not change
; after it). q, the scores and att stay f32.
; ----------------------------------------------------------------------------
gqa_attn_range:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 56                     ; 6 pushes(48) + 56 + ret(8) = 112 (16B aligned)
    ; [rsp + 0]  = layer_kv_base
    ; [rsp + 8]  = pos
    ; [rsp + 16] = att_scale (f32)
    ; [rsp + 20] = gqa_ratio (u32)
    ; [rsp + 24] = h1
    ; [rsp + 32] = kv_head_stride (max_seq * head_dim * 2)
    ; [rsp + 40] = cache step per position (head_dim * 2 bytes of f16)

    mov     [rsp + 0], rdi
    mov     [rsp + 8], rsi
    mov     [rsp + 16], edx             ; att_scale bits
    shr     rdx, 32
    mov     [rsp + 20], edx             ; gqa_ratio
    mov     [rsp + 24], r8              ; h1

    lea     rbx, [rel g_ctx]
    mov     rbp, [rbx + CTX_HEAD_DIM]
    shl     rbp, 2                      ; rbp = f32 head bytes (q, att)
    mov     rax, [rbx + CTX3_KV_HEAD_STRIDE]
    mov     [rsp + 32], rax             ; kv_head_stride
    mov     rax, rbp
    shr     rax, 1
    mov     [rsp + 40], rax             ; f16 head bytes: 256 B per position

    mov     r12, rcx                    ; h = h0
.h_lp:
    cmp     r12, [rsp + 24]
    jae     .h_done

    ; kv_h = h / gqa_ratio; r13 = layer_kv_base + kv_h * kv_head_stride
    mov     eax, r12d
    xor     edx, edx
    div     dword [rsp + 20]
    imul    rax, [rsp + 32]
    add     rax, [rsp + 0]
    mov     r13, rax

    ; q_head = buf_q + h * head_bytes
    mov     rax, r12
    imul    rax, rbp
    mov     r14, [rbx + CTX_BUF_Q]
    add     r14, rax

    ; Private score buffer scr_h = buf_att_scr + h * max_seq * 4
    mov     r11, r12
    imul    r11, [rbx + CTX_MAX_SEQ]
    shl     r11, 2
    add     r11, [rbx + CTX_BUF_ATT_SCR]

    ; Scores[0..pos]: dot(q_head, k_cache[l, kv_h, t]) * att_scale
    mov     r15, [rbx + CTX_BUF_K_CACHE]
    add     r15, r13
    xor     ecx, ecx
.sc_lp:
    cmp     rcx, [rsp + 8]
    ja      .sc_done
    push    rcx
    push    r11
    mov     rdi, r14
    mov     rsi, r15
    mov     rdx, [rbx + CTX_HEAD_DIM]
    call    dot_f32_f16
    pop     r11
    pop     rcx
    vmulss  xmm0, xmm0, [rsp + 16]
    vmovss  [r11 + rcx*4], xmm0
    add     r15, [rsp + 40]             ; contiguous +256B
    inc     rcx
    jmp     .sc_lp

.sc_done:
    push    r11
    sub     rsp, 8                      ; 16B align
    mov     rdi, r11
    mov     rsi, [rsp + 24]             ; pos (rsp+8 + 16 = rsp+24)
    inc     rsi
    call    softmax_avx2
    add     rsp, 8
    pop     r11

    ; Zero att_head = buf_att_out + h * head_bytes
    mov     rax, r12
    imul    rax, rbp
    mov     r14, [rbx + CTX_BUF_ATT_OUT]
    add     r14, rax
    vxorps  ymm0, ymm0, ymm0
    xor     eax, eax
.z_lp:
    cmp     rax, rbp
    jae     .v_acc
    vmovups [r14 + rax], ymm0
    add     rax, 32
    jmp     .z_lp

.v_acc:
    mov     r15, [rbx + CTX_BUF_V_CACHE]
    add     r15, r13
    xor     ecx, ecx
.v_lp:
    cmp     rcx, [rsp + 8]
    ja      .h_next
    vmovss  xmm0, [r11 + rcx*4]
    push    rcx
    push    r11
    mov     rdi, r14
    mov     rsi, r15
    mov     rdx, [rbx + CTX_HEAD_DIM]
    call    saxpy_f16
    pop     r11
    pop     rcx
    add     r15, [rsp + 40]             ; contiguous +256B
    inc     rcx
    jmp     .v_lp

.h_next:
    inc     r12
    jmp     .h_lp

.h_done:
    add     rsp, 56
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    vzeroupper
    ret

; ----------------------------------------------------------------------------
; void qk_norm_rope(const float *q_norm_w, const float *k_norm_w)
; rdi = attn_q_norm weights f32[head_dim], rsi = attn_k_norm weights f32[head_dim]
; In place on CTX_BUF_Q (n_heads heads) and CTX_BUF_K (n_kv_heads heads): RMSNorm of
; every head with eps = CTX_RMS_EPS, then NeoX RoPE with CTX_BUF_COS / CTX_BUF_SIN
; (compute_rope_cs must have run for this position).
; ----------------------------------------------------------------------------
qk_norm_rope:
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15                         ; 5 pushes + ret = 48: aligned
    lea     rbx, [rel g_ctx]
    mov     r14, rdi
    mov     r15, rsi

    mov     r12, [rbx + CTX_BUF_Q]
    mov     r13, [rbx + CTX_N_HEADS]
.q_lp:
    mov     rdi, r12
    mov     rsi, r12
    mov     rdx, r14
    mov     rcx, [rbx + CTX_HEAD_DIM]
    vmovss  xmm0, [rbx + CTX_RMS_EPS]
    call    rmsnorm_avx2
    mov     rax, [rbx + CTX_HEAD_DIM]
    lea     r12, [r12 + rax * 4]
    dec     r13
    jnz     .q_lp

    mov     r12, [rbx + CTX_BUF_K]
    mov     r13, [rbx + CTX_N_KV_HEADS]
.k_lp:
    mov     rdi, r12
    mov     rsi, r12
    mov     rdx, r15
    mov     rcx, [rbx + CTX_HEAD_DIM]
    vmovss  xmm0, [rbx + CTX_RMS_EPS]
    call    rmsnorm_avx2
    mov     rax, [rbx + CTX_HEAD_DIM]
    lea     r12, [r12 + rax * 4]
    dec     r13
    jnz     .k_lp

    mov     rdi, [rbx + CTX_BUF_Q]
    mov     rsi, [rbx + CTX_BUF_COS]
    mov     rdx, [rbx + CTX_BUF_SIN]
    mov     rcx, [rbx + CTX_N_HEADS]
    mov     r8, [rbx + CTX_HEAD_DIM]
    call    rope_apply_avx2
    mov     rdi, [rbx + CTX_BUF_K]
    mov     rsi, [rbx + CTX_BUF_COS]
    mov     rdx, [rbx + CTX_BUF_SIN]
    mov     rcx, [rbx + CTX_N_KV_HEADS]
    mov     r8, [rbx + CTX_HEAD_DIM]
    call    rope_apply_avx2

    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    vzeroupper
    ret

; ----------------------------------------------------------------------------
; void kv_store(uint64 layer, uint64 pos)
; Converts CTX_BUF_K / CTX_BUF_V (n_kv_heads x head_dim f32) to f16 (round to nearest
; even) at cache + layer * CTX3_KV_LAYER_STRIDE + kv_head * CTX3_KV_HEAD_STRIDE
; + pos * head_dim * 2. Requires head_dim to be a multiple of 8 (8 values per
; vcvtps2ph); model3_init already enforces head_dim % 32 == 0.
; ----------------------------------------------------------------------------
kv_store:
    lea     rax, [rel g_ctx]
    mov     r8, rdi
    imul    r8, [rax + CTX3_KV_LAYER_STRIDE]
    mov     rcx, [rax + CTX_HEAD_DIM]   ; values per head
    lea     r9, [rcx + rcx]             ; f16 head bytes
    imul    rsi, r9
    add     r8, rsi                     ; layer base + pos * head_dim * 2
    mov     rdi, [rax + CTX_BUF_K_CACHE]
    add     rdi, r8
    mov     rdx, [rax + CTX_BUF_V_CACHE]
    add     rdx, r8
    mov     rsi, [rax + CTX_BUF_K]
    mov     r9, [rax + CTX_BUF_V]
    mov     r10, [rax + CTX_N_KV_HEADS]
    mov     r11, [rax + CTX3_KV_HEAD_STRIDE]
.head_lp:
    xor     r8d, r8d                    ; value index
.cvt_lp:
    vmovups ymm0, [rsi + r8 * 4]
    vmovups ymm1, [r9 + r8 * 4]
    vcvtps2ph [rdi + r8 * 2], ymm0, 0
    vcvtps2ph [rdx + r8 * 2], ymm1, 0
    add     r8, 8
    cmp     r8, rcx
    jb      .cvt_lp
    lea     rsi, [rsi + rcx * 4]
    lea     r9, [r9 + rcx * 4]
    add     rdi, r11
    add     rdx, r11
    dec     r10
    jnz     .head_lp
    vzeroupper
    ret
