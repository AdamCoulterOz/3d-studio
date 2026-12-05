import json
import threading
import time

from conftest import WS


def test_queued_build_reads_saved_state_after_the_running_build(engine, monkeypatch):
    """A build waiting on the lock must start from what the running build saved."""
    ddir = engine.ws.design_dir(WS, "part")
    ddir.mkdir(parents=True, exist_ok=True)
    (ddir / "part.py").write_text("x = 1\n")
    (ddir / "part.parameters.json").write_text(json.dumps({"x": 1, "y": 1}))
    seen = []
    monkeypatch.setattr(engine, "_build", lambda ws, name, ddir, script, previous, *rest: seen.append(previous) or {})

    engine.lock.acquire()
    waiting = threading.Thread(target=engine.build, args=(WS, "part"), kwargs={"parameters": {"y": 2}})
    waiting.start()
    time.sleep(0.3)  # let the queued call reach the lock
    # The running build finishes and saves its parameters before letting go of the lock.
    (ddir / "part.parameters.json").write_text(json.dumps({"x": 2, "y": 1}))
    engine.lock.release()
    waiting.join(10)

    assert seen == [{"x": 2, "y": 1}]
