"""Criterion of tools/compare.py (level 3) on made-up sequences, and llama_cpp helpers that do not
need llama.cpp."""
import pytest

import compare
import llama_cpp


def test_cut_stops_at_eos_and_n():
    assert compare.cut([1, 2, 3, 4], 3) == [1, 2, 3]
    assert compare.cut([1, 151645, 3], 8) == [1, 151645]
    assert compare.cut([151643], 8) == [151643]


def test_judge_identical():
    s, d = compare.judge([1, 2, 3], [2.0, 0.5, 1.0], [9, 9, 9], [1, 2, 3], [2.0, 0.6, 1.1], [9, 9, 9], 1.0)
    assert s == "igual" and "margen mínimo 0.5000" in d


def test_judge_tie_needs_swapped_top2_and_small_swing():
    ours, theirs = [1, 2, 7], [1, 5, 8]
    m, top2 = [3.0, 0.01, 1.0], [9, 5, 9]          # llama's 5 is our second choice
    tm, ttop2 = [3.0, 0.30, 1.0], [9, 2, 9]        # our 2 is llama's second choice
    assert compare.judge(ours, m, top2, theirs, tm, ttop2, 1.0)[0] == "aviso"
    assert compare.judge(ours, m, top2, theirs, tm, ttop2, 0.2)[0] == "FALLA"            # swing 0.31
    assert compare.judge(ours, m, [9, 6, 9], theirs, tm, ttop2, 1.0)[0] == "FALLA"       # not our top-2
    assert compare.judge(ours, m, top2, theirs, tm, [9, 3, 9], 1.0)[0] == "FALLA"        # not theirs


def test_judge_lengths():
    assert compare.judge([1, 151645], [1, 1], [0, 0], [1, 151645], [1, 1], [0, 0], 1.0)[0] == "igual"
    assert compare.judge([1, 151645], [1, 1], [0, 0], [1, 2], [1, 1], [0, 0], 1.0)[0] == "FALLA"
    assert compare.judge([1], [1], [0], [1, 2], [1, 1], [0, 0], 1.0)[0] == "FALLA"


def test_chat_prompt_is_the_template():
    assert llama_cpp.chat_prompt("Hola") == "<|im_start|>user\nHola<|im_end|>\n<|im_start|>assistant\n"
    assert llama_cpp.chat_prompt("Hola", think=False).endswith("assistant\n<think>\n\n</think>\n\n")


def test_missing_llama_bin_is_an_error(tmp_path):
    with pytest.raises(llama_cpp.LlamaError, match="falta \\$LLAMA_BIN"):
        llama_cpp.check_bin("", "llama-server")
    with pytest.raises(llama_cpp.LlamaError, match="no existe"):
        llama_cpp.check_bin(str(tmp_path), "llama-server")
