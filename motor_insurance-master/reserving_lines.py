"""
Line-of-business strategies for reserving.

The ledger and the actuarial calculations are line-agnostic. Everything that is specific to a line (its coverages,
how a claim is classed for segmentation, how an initial reserve is suggested, which sub-journeys exist) lives behind
the LineReserving interface, so enabling reserving for domestic or marine later means adding a strategy and
registering it here -- not editing `if motor` checks across the code.
"""
import sqlite3
from typing import Dict, List, Optional, Tuple


class LineReserving:
    """Interface a line of business implements to be reservable."""
    line_of_business: str = ""
    coverages: Tuple[str, ...] = ()

    def segment_for_claim(self, conn: sqlite3.Connection, claim_id: str) -> Dict[str, Optional[str]]:
        """{'vehicle_class' / segment label..., 'region': ...} used to group reports."""
        raise NotImplementedError

    def suggest_initial_reserves(self, conn: sqlite3.Connection, claim_id: str, segment: Dict[str, Optional[str]]) -> Dict[str, Dict]:
        """{coverage: {'amount_minor': int, 'basis': str}}"""
        raise NotImplementedError

    def register_claim(self, conn: sqlite3.Connection, claim_id: str) -> None:
        raise NotImplementedError


_REGISTRY: Dict[str, LineReserving] = {}


def register(strategy: LineReserving) -> None:
    _REGISTRY[strategy.line_of_business] = strategy


def get_strategy(line_of_business: Optional[str]) -> Optional[LineReserving]:
    return _REGISTRY.get((line_of_business or "motor").lower())


def enabled_lines() -> List[str]:
    return sorted(_REGISTRY)
