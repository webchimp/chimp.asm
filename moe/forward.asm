; ============================================================================
; forward.asm — forward pass of one token for Qwen3-MoE (design spec section 5)
; Matrix work goes through segment jobs + pool_run (5 jobs per layer, spec section 7);
; the norms, router, SiLU * up, Q8_K of h and the weighted sum run here in between.
; ============================================================================

bits 64
default rel

%include "moe_constants.inc"

extern g_ctx
extern rmsnorm_avx2
extern compute_rope_cs
extern quantize_q8_k
extern dequant_row_q4_k
extern job_reset
extern job_add_kq
extern pool_run
extern vec_add_avx2
extern qk_norm_rope
extern kv_store
extern job_add_attn
extern silu_mul_avx2
extern saxpy_f32_avx2
extern gemv_f32_range
extern router_topk
extern dump_token_begin
extern dump_write
extern prof_mark

section .text

global moe_forward

; Absolute pointer to the weights of slot %1 (T_*) of the current layer into %2.
; r15 = descriptors of the layer, rbx = &g_ctx.
%macro TENSOR_PTR 2
    mov     %2, [r15 + %1 * TT_ENTRY + TD_OFFSET]
    add     %2, [rbx + CTX_MMAP_BASE]
%endmacro

; job_add_kq(r12 = job, slot %1 of the layer, expert %2, rows %3, xq %4, out %5)
%macro ADD_KQ 5
    mov     rdi, r12
    lea     rsi, [r15 + %1 * TT_ENTRY]
    mov     rdx, %2
    mov     rcx, %3
    mov     r8, %4
    mov     r9, %5
    call    job_add_kq
%endmacro

; prof_mark(PROF_%1); only where no caller-saved register is live
%macro MARK 1
    mov     edi, PROF_%1
    call    prof_mark
%endmacro

; ----------------------------------------------------------------------------
; void moe_forward(uint64 token, uint64 pos, uint64 want_logits)
; rdi = token id, rsi = position (< CTX_MAX_SEQ), rdx = 1 to leave the logits in
; CTX_BUF_LOGITS. Stores k, v of every layer at `pos` in the KV cache. With --dump it
; appends one record (dump_token_begin + per layer x_att, idx/w, x_moe + logits).
; ----------------------------------------------------------------------------
moe_forward:
    push    rbx
    push    rbp
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 40                     ; 48 + 40 + 8 (ret) = 96: aligned
    ; [rsp] token, [rsp + 8] pos, [rsp + 16] want_logits, [rsp + 24] layer
    lea     rbx, [rel g_ctx]
    mov     [rsp], rdi
    mov     [rsp + 8], rsi
    mov     [rsp + 16], rdx
    call    dump_token_begin
    MARK    EMB
    mov     rax, [rbx + CTX3_TOKS]      ; token history (SAVE writes it to the .kvc)
    mov     ecx, [rsp]
    mov     rdx, [rsp + 8]
    mov     [rax + rdx * 4], ecx

    ; x = dequant(token_embd[token])
    mov     rdi, [rsp]
    imul    rdi, [rbx + CTX3_EMB_ROW_BYTES]
    add     rdi, [rbx + CTX_EMB_PTR]
    mov     rsi, [rbx + CTX_BUF_X]
    mov     rdx, [rbx + CTX_DIM]
    call    dequant_row_q4_k

    ; cos / sin of this position, shared by every layer
    mov     rdi, [rbx + CTX_BUF_COS]
    mov     rsi, [rbx + CTX_BUF_SIN]
    mov     rdx, [rbx + CTX_BUF_INV_FREQ]
    mov     rcx, [rbx + CTX_HEAD_DIM]
    shr     rcx, 1
    mov     r8, [rsp + 8]
    call    compute_rope_cs

    mov     qword [rsp + 24], 0
    mov     r15, [rbx + CTX3_TT_PTR]
    mov     r12, [rbx + CTX3_BUF_JOB]
.layer_lp:
    mov     rax, [rsp + 24]
    cmp     rax, [rbx + CTX_N_LAYERS]
    jae     .layers_done
    MARK    ROW

    ; ---- attention ----
    mov     rdi, [rbx + CTX_BUF_XB]
    mov     rsi, [rbx + CTX_BUF_X]
    TENSOR_PTR T_ATTN_NORM, rdx
    mov     rcx, [rbx + CTX_DIM]
    vmovss  xmm0, [rbx + CTX_RMS_EPS]
    call    rmsnorm_avx2
    mov     rdi, [rbx + CTX_BUF_XB]
    mov     rsi, [rbx + CTX3_BUF_XQ8]
    mov     rdx, [rbx + CTX_DIM]
    call    quantize_q8_k

    mov     rdi, r12
    call    job_reset
    ADD_KQ  T_ATTN_Q, 0, [rbx + CTX_Q_DIM], [rbx + CTX3_BUF_XQ8], [rbx + CTX_BUF_Q]
    ADD_KQ  T_ATTN_K, 0, [rbx + CTX_KV_DIM], [rbx + CTX3_BUF_XQ8], [rbx + CTX_BUF_K]
    ADD_KQ  T_ATTN_V, 0, [rbx + CTX_KV_DIM], [rbx + CTX3_BUF_XQ8], [rbx + CTX_BUF_V]
    MARK    QKV
    mov     rdi, r12
    call    pool_run                    ; job 1: q_dim + 2 * kv_dim rows
    MARK    ROW

    TENSOR_PTR T_ATTN_Q_NORM, rdi
    TENSOR_PTR T_ATTN_K_NORM, rsi
    call    qk_norm_rope
    mov     rdi, [rsp + 24]
    mov     rsi, [rsp + 8]
    call    kv_store

    mov     rdi, r12
    call    job_reset
    mov     rdi, r12
    mov     rsi, [rsp + 24]
    imul    rsi, [rbx + CTX3_KV_LAYER_STRIDE]
    mov     rdx, [rsp + 8]
    mov     rcx, [rbx + CTX_N_HEADS]
    call    job_add_attn
    MARK    ATTN
    mov     rdi, r12
    call    pool_run                    ; job 2: n_heads heads
    MARK    ROW

    mov     rdi, [rbx + CTX_BUF_ATT_OUT]
    mov     rsi, [rbx + CTX3_BUF_XQ8]
    mov     rdx, [rbx + CTX_Q_DIM]
    call    quantize_q8_k
    mov     rdi, r12
    call    job_reset
    ADD_KQ  T_ATTN_OUTPUT, 0, [rbx + CTX_DIM], [rbx + CTX3_BUF_XQ8], [rbx + CTX_BUF_XB]
    MARK    WO
    mov     rdi, r12
    call    pool_run                    ; job 3: dim rows of Wo -> xb
    MARK    ROW
    mov     rdi, [rbx + CTX_BUF_X]
    mov     rsi, [rbx + CTX_BUF_XB]
    mov     rdx, [rbx + CTX_DIM]
    call    vec_add_avx2                ; x += Wo * att

    mov     rdi, [rbx + CTX_BUF_X]
    mov     rsi, [rbx + CTX_DIM]
    shl     rsi, 2
    call    dump_write                  ; x_att

    ; ---- MoE ----
    mov     rdi, [rbx + CTX_BUF_XB]
    mov     rsi, [rbx + CTX_BUF_X]
    TENSOR_PTR T_FFN_NORM, rdx
    mov     rcx, [rbx + CTX_DIM]
    vmovss  xmm0, [rbx + CTX_RMS_EPS]
    call    rmsnorm_avx2

    MARK    ROUTER
    TENSOR_PTR T_FFN_GATE_INP, rdi
    mov     rsi, [rbx + CTX_BUF_XB]
    mov     rdx, [rbx + CTX3_BUF_ROUTER]
    mov     rcx, [rbx + CTX_DIM]
    xor     r8d, r8d
    mov     r9, [rbx + CTX3_N_EXPERTS]
    call    gemv_f32_range              ; router logits (F32 weights, f32 xb)
    mov     rdi, [rbx + CTX3_BUF_ROUTER]
    mov     rsi, [rbx + CTX3_N_EXPERTS]
    mov     rdx, [rbx + CTX3_N_EXP_USED]
    mov     rcx, [rbx + CTX3_BUF_SEL]
    lea     r8, [rcx + rdx * 4]         ; w right after idx
    mov     r9, [rbx + CTX3_FLAGS]
    and     r9, H3_FLAG_NORM_TOPK_PROB
    call    router_topk
    MARK    ROW

    mov     rdi, [rbx + CTX_BUF_XB]
    mov     rsi, [rbx + CTX3_BUF_XQ8]
    mov     rdx, [rbx + CTX_DIM]
    call    quantize_q8_k

    ; job 4: gate and up of every chosen expert; slot i writes
    ; GU[i][0][0..ff) = gate, GU[i][1][0..ff) = up
    mov     rdi, r12
    call    job_reset
    xor     r13d, r13d                  ; slot i
.gu_lp:
    mov     rax, [rbx + CTX3_BUF_SEL]
    mov     ebp, [rax + r13 * 4]        ; expert e
    mov     r14, r13
    imul    r14, [rbx + CTX3_EXPERT_FF]
    shl     r14, 3
    add     r14, [rbx + CTX3_BUF_GU]    ; &GU[i][0]
    ADD_KQ  T_FFN_GATE_EXPS, rbp, [rbx + CTX3_EXPERT_FF], [rbx + CTX3_BUF_XQ8], r14
    mov     r9, [rbx + CTX3_EXPERT_FF]
    lea     r9, [r14 + r9 * 4]          ; &GU[i][1]
    ADD_KQ  T_FFN_UP_EXPS, rbp, [rbx + CTX3_EXPERT_FF], [rbx + CTX3_BUF_XQ8], r9
    inc     r13
    cmp     r13, [rbx + CTX3_N_EXP_USED]
    jb      .gu_lp
    MARK    GU
    mov     rdi, r12
    call    pool_run                    ; 2 * n_used * ff rows
    MARK    ROW

    ; h_i = SiLU(gate_i) * up_i, then Q8_K into its own HQ slot
    xor     r13d, r13d
.h_lp:
    mov     r14, r13
    imul    r14, [rbx + CTX3_EXPERT_FF]
    shl     r14, 3
    add     r14, [rbx + CTX3_BUF_GU]
    mov     rdi, r14
    mov     rsi, [rbx + CTX3_EXPERT_FF]
    lea     rsi, [r14 + rsi * 4]
    mov     rdx, [rbx + CTX3_EXPERT_FF]
    call    silu_mul_avx2
    mov     rdi, r14
    mov     rsi, r13
    imul    rsi, [rbx + CTX3_HQ_STRIDE]
    add     rsi, [rbx + CTX3_BUF_HQ]
    mov     rdx, [rbx + CTX3_EXPERT_FF]
    call    quantize_q8_k
    inc     r13
    cmp     r13, [rbx + CTX3_N_EXP_USED]
    jb      .h_lp

    ; job 5: down of every chosen expert, y_i = Y[i][0..dim)
    mov     rdi, r12
    call    job_reset
    xor     r13d, r13d
.down_lp:
    mov     rax, [rbx + CTX3_BUF_SEL]
    mov     ebp, [rax + r13 * 4]
    mov     r14, r13
    imul    r14, [rbx + CTX3_HQ_STRIDE]
    add     r14, [rbx + CTX3_BUF_HQ]    ; hq_i
    mov     r9, r13
    imul    r9, [rbx + CTX_DIM]
    shl     r9, 2
    add     r9, [rbx + CTX3_BUF_Y]      ; y_i
    ADD_KQ  T_FFN_DOWN_EXPS, rbp, [rbx + CTX_DIM], r14, r9
    inc     r13
    cmp     r13, [rbx + CTX3_N_EXP_USED]
    jb      .down_lp
    MARK    DOWN
    mov     rdi, r12
    call    pool_run                    ; n_used * dim rows
    MARK    ROW

    ; x += sum_i w_i * y_i, in slot order
    xor     r13d, r13d
.acc_lp:
    mov     rdi, [rbx + CTX_BUF_X]
    mov     rsi, r13
    imul    rsi, [rbx + CTX_DIM]
    shl     rsi, 2
    add     rsi, [rbx + CTX3_BUF_Y]
    mov     rdx, [rbx + CTX_DIM]
    mov     rax, [rbx + CTX3_BUF_SEL]
    mov     rcx, [rbx + CTX3_N_EXP_USED]
    lea     rax, [rax + rcx * 4]        ; w
    vmovss  xmm0, [rax + r13 * 4]
    call    saxpy_f32_avx2
    inc     r13
    cmp     r13, [rbx + CTX3_N_EXP_USED]
    jb      .acc_lp

    mov     rdi, [rbx + CTX3_BUF_SEL]
    mov     rsi, [rbx + CTX3_N_EXP_USED]
    shl     rsi, 3
    call    dump_write                  ; idx, w
    mov     rdi, [rbx + CTX_BUF_X]
    mov     rsi, [rbx + CTX_DIM]
    shl     rsi, 2
    call    dump_write                  ; x_moe

    inc     qword [rsp + 24]
    add     r15, TT_LAYER_STRIDE
    jmp     .layer_lp

.layers_done:
    cmp     qword [rsp + 16], 0
    je      .done
    mov     rdi, [rbx + CTX_BUF_XB]
    mov     rsi, [rbx + CTX_BUF_X]
    mov     rdx, [rbx + CTX_FINAL_NORM_PTR]
    mov     rcx, [rbx + CTX_DIM]
    vmovss  xmm0, [rbx + CTX_RMS_EPS]
    call    rmsnorm_avx2
    mov     rdi, [rbx + CTX_BUF_XB]
    mov     rsi, [rbx + CTX3_BUF_XQ8]
    mov     rdx, [rbx + CTX_DIM]
    call    quantize_q8_k
    mov     rdi, r12
    call    job_reset
    mov     rdi, r12
    lea     rsi, [rbx + CTX3_OUT_DESC]
    xor     edx, edx
    mov     rcx, [rbx + CTX_VOCAB_SIZE]
    mov     r8, [rbx + CTX3_BUF_XQ8]
    mov     r9, [rbx + CTX_BUF_LOGITS]
    call    job_add_kq
    MARK    OUT
    mov     rdi, r12
    call    pool_run                    ; output: vocab rows
    MARK    ROW
    mov     rdi, [rbx + CTX_BUF_LOGITS]
    mov     rsi, [rbx + CTX_VOCAB_SIZE]
    shl     rsi, 2
    call    dump_write                  ; logits
.done:
    add     rsp, 40
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbp
    pop     rbx
    vzeroupper                          ; ymm used by the shared saxpy / silu calls
    ret
