"""Lets the tests import the studio integration, and its feed modules on their own (they need no Home Assistant)."""
import sys
from pathlib import Path

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parent))
sys.path.insert(0, str(here.parent / "custom_components" / "studio"))
