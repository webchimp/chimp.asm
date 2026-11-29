import os
import sys

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(REPO, "tools"))
sys.path.insert(0, os.path.dirname(__file__))


def real_path(var):
    """Ruta de un archivo del modelo real tomada de la variable de entorno `var`.
    Se llama dentro del test (no al importar) para que el resto de la suite corra.
      - MOE_SKIP_REAL=1        -> skip (opt-out explicito)
      - variable vacia/ausente -> FALLA (nada de falsos verdes)
      - archivo inexistente    -> skip
    """
    import pytest
    if os.environ.get("MOE_SKIP_REAL") == "1":
        pytest.skip("MOE_SKIP_REAL=1")
    path = os.environ.get(var, "")
    if not path:
        pytest.fail(f"falta la variable ${var}: corre 'source tools/env.sh' antes de pytest", pytrace=False)
    if not os.path.exists(path):
        pytest.skip(f"no existe {path} (${var})")
    return path


def heavy():
    """Pruebas pesadas del modelo real (pre-carga (madvise POPULATE_READ) de ~18.6 GB y minutos
    de NumPy): corren por omisión; MOE_SKIP_HEAVY=1 las omite de forma explícita."""
    import pytest
    if os.environ.get("MOE_SKIP_HEAVY") == "1":
        pytest.skip("MOE_SKIP_HEAVY=1")
