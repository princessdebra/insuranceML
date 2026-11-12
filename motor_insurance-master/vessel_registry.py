"""
Kenyan-coast vessel registry for Marine Hull reconstruction.

Deliberately NOT a copy of vehicle_registry.py with the field names changed.
A vessel moving through water and a car moving on a road share exactly one
piece of physics: conservation of momentum. Everything else here is worked
out from what's actually true of a hull in water, not ported from the car
model:

- `added_mass_coefficient` -- a vessel accelerating/decelerating must also
  move the water around it. This has no car analogue at all (a car doesn't
  displace a fluid medium) and materially changes the effective mass used in
  momentum conservation -- omitting it would be a real physics error, not a
  simplification.
- `hull_energy_threshold_low_j` / `_high_j` -- replaces the car model's
  McHenry crumple-zone coefficients entirely. McHenry assumes a sheet-metal
  crumple zone; a fiberglass hull fractures/delaminates, a wooden hull
  splits, a steel hull deforms plastically -- three qualitatively different
  failure modes, not points on one stiffness curve. Rather than invent a
  pseudo-precise formula with no calibration data behind it (the same
  discipline vehicle_registry.py's own docstring applies to motorcycles --
  "no equivalent literature, so don't pretend"), this uses a documented
  energy-threshold band per hull material, sourced from small-craft
  collision-safety literature at the order-of-magnitude level that's
  actually defensible.

CONFIDENCE
----------
Same split vehicle_registry.py uses: `dimension_confidence` (displacement/
size -- reasonably well known for named classes) vs `stiffness_confidence`
(the energy-threshold band -- genuinely uncertain, no Kenyan-fleet
collision data exists to calibrate against). This remains provisional,
methodologically documented, not measured from real claims/repair data --
same upgrade path vehicle_registry.py already documents: real data from Old
Mutual would replace these estimates.
"""

import logging
from dataclasses import dataclass, field, asdict
from typing import Optional

logger = logging.getLogger(__name__)


@dataclass
class VesselProfile:
    vessel_class: str
    hull_material: str  # "steel" | "fiberglass" | "wood"

    displacement_kg: float
    length_overall_m: float = 8.0
    beam_m: float = 2.5
    draft_m: float = 0.8

    # Naval-architecture correction with no car equivalent: the effective
    # mass a vessel presents to momentum conservation includes the water it
    # must accelerate along with itself. ~1.15-1.35x displacement depending
    # on hull form is the standard published range for surge/sway motion;
    # a single class-average value is honest enough at this level of
    # analysis (same precision discipline as vehicle_registry.py's own
    # single crumple_A/B per class rather than a full stiffness curve).
    added_mass_coefficient: float = 1.2

    # Energy-absorption-to-failure band, joules, replacing crumple_A/B.
    # A computed impact energy inside this band is consistent with the
    # "moderate" damage class; below it, damage should be cosmetic; above
    # it, damage should include structural breach/holing. See module
    # docstring -- these are order-of-magnitude literature bands per hull
    # material, not measured from this fleet.
    hull_energy_threshold_low_j: float = 5_000.0
    hull_energy_threshold_high_j: float = 40_000.0

    data_source: str = "small_craft_literature_class_estimate"
    dimension_confidence: float = 0.7
    stiffness_confidence: float = 0.4
    confidence: float = field(init=False, default=0.0)

    def to_dict(self):
        return asdict(self)

    def __post_init__(self):
        self.confidence = round(
            (self.stiffness_confidence * 0.6) + (self.dimension_confidence * 0.4), 2
        )

    @property
    def effective_mass_kg(self) -> float:
        return self.displacement_kg * self.added_mass_coefficient


# Kenyan-coast-relevant vessel classes. Displacement figures are
# order-of-magnitude estimates for the named class (a "coastal charter
# catamaran" spans a real size range) -- dimension_confidence reflects that.
VESSEL_REGISTRY: dict[str, VesselProfile] = {
    "fiberglass_charter": VesselProfile(
        vessel_class="Fiberglass charter/leisure craft",
        hull_material="fiberglass",
        displacement_kg=4500, length_overall_m=9.5, beam_m=3.0, draft_m=0.9,
        added_mass_coefficient=1.2,
        hull_energy_threshold_low_j=4_000, hull_energy_threshold_high_j=30_000,
        dimension_confidence=0.7, stiffness_confidence=0.4,
    ),
    "wooden_dhow": VesselProfile(
        vessel_class="Wooden artisanal dhow",
        hull_material="wood",
        displacement_kg=3500, length_overall_m=10.0, beam_m=2.8, draft_m=1.0,
        added_mass_coefficient=1.25,
        # Wood splits/fractures at a lower sustained-energy threshold than
        # fiberglass laminate -- reflected as a lower high-end band, not a
        # uniformly "weaker" material (a solid timber hull can locally
        # absorb a hard, low-energy knock better than thin fiberglass does).
        hull_energy_threshold_low_j=3_000, hull_energy_threshold_high_j=22_000,
        dimension_confidence=0.6, stiffness_confidence=0.35,
    ),
    "steel_coastal_cargo": VesselProfile(
        vessel_class="Steel coastal cargo vessel",
        hull_material="steel",
        displacement_kg=45_000, length_overall_m=28.0, beam_m=7.0, draft_m=2.8,
        added_mass_coefficient=1.15,
        hull_energy_threshold_low_j=40_000, hull_energy_threshold_high_j=250_000,
        dimension_confidence=0.65, stiffness_confidence=0.45,
    ),
    # Synthetic high-mass "seabed" pseudo-vessel for grounding reconstruction
    # -- the seabed doesn't move, so momentum conservation correctly reduces
    # to a single-body relation when this is used as V2 (same principle
    # vehicle_registry.py's own "fixed_object" entry uses for a barrier/wall,
    # applied here because "immovable" is immovable regardless of domain).
    "seabed": VesselProfile(
        vessel_class="Seabed (grounding contact)",
        hull_material="n/a",
        displacement_kg=5_000_000, added_mass_coefficient=1.0,
        hull_energy_threshold_low_j=0, hull_energy_threshold_high_j=0,
        dimension_confidence=1.0, stiffness_confidence=1.0,
    ),
}

FALLBACK_BY_VESSEL_USE: dict[str, str] = {
    "coastal charter": "fiberglass_charter",
    "leisure": "fiberglass_charter",
    "charter": "fiberglass_charter",
    "artisanal fishing": "wooden_dhow",
    "fishing": "wooden_dhow",
    "cargo": "steel_coastal_cargo",
    "coastal trader": "steel_coastal_cargo",
}


def get_vessel_profile(vessel_use: Optional[str], hull_material: Optional[str] = None) -> tuple[VesselProfile, str]:
    """
    Resolve a VesselProfile for the INSURED vessel from its policy's
    vessel_use text, or for the OTHER vessel from a free-text description
    given at intake (e.g. "fishing dhow", "steel cargo ship") via the same
    keyword match.
    """
    text = (vessel_use or "").lower()

    for keyword, key in FALLBACK_BY_VESSEL_USE.items():
        if keyword in text:
            return VESSEL_REGISTRY[key], "vessel_use_match"

    if hull_material:
        hm = hull_material.lower()
        for key, profile in VESSEL_REGISTRY.items():
            if profile.hull_material == hm:
                logger.warning(f"Vessel registry: no vessel_use match for '{vessel_use}' -- using hull_material fallback ({hm})")
                return profile, "hull_material_fallback"

    logger.warning(f"Vessel registry: no match for vessel_use='{vessel_use}' -- using generic fiberglass fallback")
    return VESSEL_REGISTRY["fiberglass_charter"], "generic_fallback"


def match_other_vessel_from_text(description: Optional[str]) -> tuple[VesselProfile, str]:
    """Free-text match for the OTHER vessel in a collision (the claimant
    describes it, e.g. 'a fishing dhow', 'a steel tanker') -- same keyword
    approach as get_vessel_profile, kept as its own entry point since the
    input here is unstructured narrative text, not a policy field."""
    return get_vessel_profile(description)


def get_seabed_profile() -> VesselProfile:
    return VESSEL_REGISTRY["seabed"]
