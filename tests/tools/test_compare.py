"""Criterion of tools/compare.py (level 3) on made-up sequences and synthetic dumps, and
tools/llama_cpp.py against a stand-in llama-server (fake_llama_server.py) and, if $LLAMA_BIN is
there, the real llama-server on the tiny synthetic model (light)."""
import io
import json
import os
import socket
import sys

import numpy as np
import pytest

from conftest import real_path
import compare
import llama_cpp
import synth

FAKE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake_llama_server.py")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
def fake_bin(tmp_path, monkeypatch):
    """Directory with an executable llama-server that runs fake_llama_server.py."""
    exe = tmp_path / "llama-server"
    exe.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{FAKE}" "$@"\n')
    exe.chmod(0o755)
    monkeypatch.setenv("FAKE_BODY", str(tmp_path / "body.json"))
    monkeypatch.setenv("FAKE_RESPONSE", str(tmp_path / "response.json"))
    return str(tmp_path)


def server(fake_bin, **kw):
    return llama_cpp.Server(fake_bin, "/no/model.gguf", 2, port=free_port(), **kw)


def test_server_refuses_a_busy_port(fake_bin):
    with socket.socket() as other:
        other.bind(("127.0.0.1", 0))
        other.listen()
        srv = llama_cpp.Server(fake_bin, "/no/model.gguf", 2, port=other.getsockname()[1])
        with pytest.raises(llama_cpp.LlamaError, match="ya está en uso"):
            srv.__enter__()
        assert srv.proc is None                        # nothing was started


def test_server_startup_timeout_terminates_it(fake_bin, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "never")
    srv = server(fake_bin, startup_timeout=3)
    with pytest.raises(llama_cpp.LlamaError, match="no respondió en 3 s"):
        with srv:
            pass
    assert srv.proc.poll() is not None and srv.log is None


def test_server_ctrl_c_during_startup_terminates_it(fake_bin, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "never")
    srv = server(fake_bin)
    real_sleep, calls = llama_cpp.time.sleep, []

    def interrupt(s):                                  # Ctrl-C once, in the wait loop of startup
        if not calls:
            calls.append(s)
            raise KeyboardInterrupt
        real_sleep(s)                                  # (Popen.wait sleeps too)
    monkeypatch.setattr(llama_cpp.time, "sleep", interrupt)
    with pytest.raises(KeyboardInterrupt):
        srv.__enter__()
    assert srv.proc.poll() is not None and srv.log is None


def test_server_exit_reports_its_stderr(fake_bin, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "die")
    srv = server(fake_bin)
    with pytest.raises(llama_cpp.LlamaError, match="código 3.*no se pudo cargar el modelo"):
        srv.__enter__()


def test_server_must_be_alive_after_health_ok(fake_bin, monkeypatch):
    """/health answered by someone else while our process died: an error, not success."""
    monkeypatch.setenv("FAKE_MODE", "die")
    monkeypatch.setenv("FAKE_DELAY", "0.5")
    srv = server(fake_bin)

    def foreign_health(url, timeout=None):
        srv.proc.wait(timeout=30)
        return io.BytesIO(b'{"status": "ok"}')
    monkeypatch.setattr(llama_cpp.urllib.request, "urlopen", foreign_health)
    with pytest.raises(llama_cpp.LlamaError, match="ya terminó"):
        srv.__enter__()


def test_server_stderr_is_drained(fake_bin, monkeypatch):
    """300 KB of stderr before /health: with an undrained PIPE the server would block forever."""
    monkeypatch.setenv("FAKE_MODE", "spam")
    srv = server(fake_bin, startup_timeout=60)
    with srv:
        assert "fin del spam" in srv.log_tail()
        proc = srv.proc
    assert proc.poll() is not None


def completion(steps):
    """/completion answer for [(chosen id, [(id, logprob), ...]), ...]."""
    return {"tokens": [t for t, _ in steps], "generation_settings": dict(llama_cpp.NEUTRAL),
            "completion_probabilities": [{"id": t, "top_logprobs": [{"id": i, "logprob": lp} for i, lp in top]}
                                         for t, top in steps]}


def test_complete_pins_neutral_sampling(fake_bin, tmp_path, monkeypatch):
    steps = [(5, [(5, -0.1), (7, -2.5)]), (9, [(9, -0.3), (5, -1.9)])]
    (tmp_path / "response.json").write_text(json.dumps(completion(steps)))
    with server(fake_bin) as srv:
        got = srv.complete([1, 2, 3], 2)
    assert got == steps
    body = json.loads((tmp_path / "body.json").read_text())
    assert body["prompt"] == [1, 2, 3] and body["n_predict"] == 2 and body["n_probs"] == 2
    for k, v in llama_cpp.NEUTRAL.items():
        assert body[k] == v, k
    assert body["samplers"] == ["top_k"] and body["repeat_penalty"] == 1.0 and body["dry_multiplier"] == 0.0


def test_parse_completion_checks():
    ok = [(5, [(5, -0.1), (7, -2.5)])]
    assert llama_cpp.parse_completion(completion(ok)) == ok
    tie = [(7, [(5, -0.7), (7, -0.7)])]                    # exact tie: either top-1 is fine
    assert llama_cpp.parse_completion(completion(tie)) == tie
    with pytest.raises(llama_cpp.LlamaError, match="no eligió su top-1 en el token 0"):
        llama_cpp.parse_completion(completion([(7, [(5, -0.1), (7, -2.5)])]))
    with pytest.raises(llama_cpp.LlamaError, match="no eligió su top-1"):
        llama_cpp.parse_completion(completion([(8, [(5, -0.1), (7, -2.5)])]))
    res = completion(ok)
    res["generation_settings"]["repeat_penalty"] = 1.1
    with pytest.raises(llama_cpp.LlamaError, match="no aplicó repeat_penalty"):
        llama_cpp.parse_completion(res)
    res = completion(ok)
    res["tokens"] = [5, 6]
    with pytest.raises(llama_cpp.LlamaError, match="no coinciden"):
        llama_cpp.parse_completion(res)
    res = completion(ok)
    del res["generation_settings"]                         # not echoed: nothing to check
    assert llama_cpp.parse_completion(res) == ok


def test_real_server_on_the_tiny_model(tmp_path):
    """The real llama-server b12818 (light: the synthetic model) takes the pinned settings, picks
    its top-1 and is gone after the with block."""
    llama_bin = real_path("LLAMA_BIN")
    s = synth.make_forward_model(str(tmp_path), llama_keys=True)
    srv = llama_cpp.Server(llama_bin, s["gguf"], 2, port=free_port(), ctx=128, startup_timeout=120)
    with srv:
        steps = srv.complete([104, 101, 108], 1)
    assert len(steps) == 1 and steps[0][0] == steps[0][1][0][0]
    assert srv.proc.poll() is not None


def rec(token, logits=None):
    return dict(token=token, pos=0, logits=None if logits is None else np.asarray(logits, np.float32))


def test_from_dump_greedy_records():
    recs = [rec(1), rec(2, [0.0, 0.5, 3.0, 1.0]), rec(2, [4.0, 0.0, 0.1, 0.2]), rec(0, [0.0, 0.1, 0.3, 0.2])]
    prompt, gen, margins, top2 = compare.from_dump(recs, 8)
    assert prompt == [1, 2] and gen == [2, 0, 2] and top2 == [3, 3, 3]
    assert margins == pytest.approx([2.0, 3.8, 0.1])
    assert compare.from_dump(recs, 2)[1] == [2, 0]


def test_from_dump_rejects_sampled_tokens():
    recs = [rec(1), rec(2, [0.0, 0.5, 3.0, 1.0]), rec(3, [4.0, 0.0, 0.1, 0.2])]
    with pytest.raises(compare.CompareError, match="no generó en greedy: el token 2 del --dump es 3"):
        compare.from_dump(recs, 8)


def test_from_dump_without_logits():
    with pytest.raises(compare.CompareError, match="no tiene registros con logits"):
        compare.from_dump([rec(1), rec(2)], 8)


@pytest.mark.parametrize("args,msg", [(["-n", "0"], "-n tiene que ser al menos 1"),
                                      (["-r", "0"], "-r tiene que ser al menos 1")])
def test_compare_rejects_zero_counts(monkeypatch, capsys, args, msg):
    monkeypatch.setattr(sys, "argv", ["compare.py", "--model", "x", "--gguf", "y", *args])
    with pytest.raises(SystemExit) as e:
        compare.main()
    assert e.value.code == 2 and msg in capsys.readouterr().err


def test_judge_stops_at_the_first_divergence():
    """Only the first divergence counts: a FALLA there is not rescued by tokens that agree again or
    by a tie later, and the detail names that first position."""
    ours, theirs = [1, 2, 3, 4], [1, 9, 3, 5]
    m, tm = [3.0, 2.0, 1.0, 0.01], [3.0, 2.0, 1.0, 0.01]
    top2, ttop2 = [0, 8, 0, 5], [0, 7, 0, 4]
    s, d = compare.judge(ours, m, top2, theirs, tm, ttop2, 1.0)
    assert s == "FALLA" and "token 1:" in d
    s, d = compare.judge([1, 2, 7], [3.0, 0.01, 0.0], [9, 5, 9], [1, 5, 8], [3.0, 0.3, 9.0], [9, 2, 9], 1.0)
    assert s == "aviso" and "token 1:" in d                # the later, huge difference is not looked at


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
