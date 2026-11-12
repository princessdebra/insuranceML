"""
Repair shop directory seed + location gazetteer.

The garages below were collected from public insurer panel / garage listings
(Britam's garage list and the CIC approved-panel list, republished at the URLs
in SOURCES). Names, roads and phone numbers are as published there; where a
listing gave no usable phone number, none is stored. No emails were published,
so none are stored either.

Coordinates are AREA-LEVEL (the centre of the road/estate/town named in the
listing), not surveyed positions -- good enough to rank "how far from the
accident", not to navigate to a door. Listings are also several years old, so
the analyst should still confirm availability with the shop (which is exactly
what the chat flow is for).
"""
import math
import re
from typing import Dict, List, Optional, Tuple

SOURCES = {
    "britam": "https://ke.britam.com/help/other-services",
    "cic": "https://victormatara.com/list-of-cic-approved-panel-of-garages/",
}

# area key -> (lat, lng, town)
AREAS: Dict[str, Tuple[float, float, str]] = {
    "industrial area": (-1.3085, 36.8530, "Nairobi"),
    "enterprise road": (-1.3040, 36.8490, "Nairobi"),
    "lusaka road": (-1.3100, 36.8500, "Nairobi"),
    "mombasa road": (-1.3250, 36.8700, "Nairobi"),
    "baba dogo": (-1.2400, 36.8700, "Nairobi"),
    "ruaraka": (-1.2450, 36.8800, "Nairobi"),
    "thika road": (-1.2300, 36.8850, "Nairobi"),
    "ngong road": (-1.3000, 36.7900, "Nairobi"),
    "kampala road": (-1.3020, 36.8450, "Nairobi"),
    "langata": (-1.3300, 36.8000, "Nairobi"),
    "karen": (-1.3300, 36.7100, "Nairobi"),
    "lavington": (-1.2800, 36.7700, "Nairobi"),
    "buruburu": (-1.2850, 36.8750, "Nairobi"),
    "jogoo road": (-1.2900, 36.8600, "Nairobi"),
    "doonholm": (-1.3000, 36.9000, "Nairobi"),
    "outer ring road": (-1.2850, 36.8900, "Nairobi"),
    "dagoretti": (-1.2950, 36.7500, "Nairobi"),
    "safari park": (-1.2200, 36.8900, "Nairobi"),
    "wilson airport": (-1.3200, 36.8150, "Nairobi"),
    "eastern bypass": (-1.2700, 36.9300, "Nairobi"),
    "westlands": (-1.2680, 36.8110, "Nairobi"),
    "upperhill": (-1.2980, 36.8180, "Nairobi"),
    "kiambu road": (-1.2000, 36.8300, "Nairobi"),
    "south airport road": (-1.3300, 36.8600, "Nairobi"),
    "likoni road": (-1.3050, 36.8400, "Nairobi"),
    "nairobi": (-1.2864, 36.8172, "Nairobi"),
    "thika": (-1.0332, 37.0693, "Thika"),
    "mombasa": (-4.0435, 39.6682, "Mombasa"),
    "majengo": (-4.0560, 39.6600, "Mombasa"),
    "kisauni": (-4.0000, 39.7100, "Mombasa"),
    "changamwe": (-4.0230, 39.6200, "Mombasa"),
    "nakuru": (-0.3031, 36.0800, "Nakuru"),
    "naivasha": (-0.7172, 36.4310, "Naivasha"),
    "kisumu": (-0.0917, 34.7680, "Kisumu"),
    "eldoret": (0.5143, 35.2698, "Eldoret"),
    "nyeri": (-0.4167, 36.9500, "Nyeri"),
    "meru": (0.0470, 37.6490, "Meru"),
    "embu": (-0.5390, 37.4570, "Embu"),
    "machakos": (-1.5177, 37.2634, "Machakos"),
    "nanyuki": (0.0067, 37.0722, "Nanyuki"),
    "muranga": (-0.7210, 37.1520, "Murang'a"),
    "kitui": (-1.3667, 38.0106, "Kitui"),
    "kisii": (-0.6773, 34.7796, "Kisii"),
    "malindi": (-3.2192, 40.1169, "Malindi"),
    "kitale": (1.0157, 35.0062, "Kitale"),
    "kerugoya": (-0.4990, 37.2800, "Kerugoya"),
}

# Longest keys first so "industrial area" wins over "nairobi" etc.
_AREA_KEYS = sorted(AREAS, key=len, reverse=True)
_ALIASES = {
    "nbi": "nairobi", "msa": "mombasa", "ngong rd": "ngong road", "thika rd": "thika road",
    "mombasa rd": "mombasa road", "waiyaki way": "westlands", "uhuru highway": "nairobi",
    "kasarani": "thika road", "githurai": "thika road", "kahawa": "thika road", "roysambu": "thika road",
    "embakasi": "doonholm", "syokimau": "mombasa road", "athi river": "mombasa road", "utawala": "eastern bypass",
    "kileleshwa": "lavington", "kilimani": "upperhill", "south b": "industrial area", "south c": "langata",
    "kayole": "eastern bypass", "donholm": "doonholm", "mbagathi": "langata", "rongai": "ngong road",
    "kikuyu": "dagoretti", "limuru road": "kiambu road", "ruiru": "thika road", "juja": "thika",
    "nyali": "mombasa", "bamburi": "mombasa", "likoni": "mombasa", "diani": "mombasa",
}


def resolve_location(text: Optional[str]) -> Optional[dict]:
    """Best-effort 'where was this?' from free text. None if nothing matches."""
    if not text:
        return None
    t = re.sub(r"[^a-z0-9' ]+", " ", text.lower())
    t = re.sub(r"\s+", " ", t).strip()
    for alias, key in sorted(_ALIASES.items(), key=lambda kv: -len(kv[0])):
        if re.search(rf"\b{re.escape(alias)}\b", t):
            lat, lng, town = AREAS[key]
            return {"lat": lat, "lng": lng, "town": town, "matched": alias, "precision": "area"}
    for key in _AREA_KEYS:
        if re.search(rf"\b{re.escape(key)}\b", t):
            lat, lng, town = AREAS[key]
            return {"lat": lat, "lng": lng, "town": town, "matched": key, "precision": "area" if key != town.lower() else "town"}
    return None


def haversine_km(a_lat: float, a_lng: float, b_lat: float, b_lng: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(a_lat), math.radians(b_lat)
    dphi = p2 - p1
    dl = math.radians(b_lng - a_lng)
    h = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))


def _phones(*raw: str) -> Optional[str]:
    """Keeps only numbers that look complete (mobile 07xx/01xx or 020 landline)."""
    out = []
    for r in raw:
        digits = re.sub(r"\D", "", r)
        if digits.startswith("254"):
            digits = "0" + digits[3:]
        if len(digits) == 9 and digits[0] in "71":
            digits = "0" + digits
        if len(digits) == 10 and digits[:2] in ("07", "01", "02") and digits not in out:
            out.append(digits)
    return ", ".join(out) if out else None


# (name, area key, address as listed, phone strings, source)
_RAW: List[Tuple[str, str, str, List[str], str]] = [
    ("Ace Autocentre", "enterprise road", "Gilgil Road off Enterprise Road, Industrial Area", ["0722 529 178", "0718 391 540", "0786 622 509"], "britam"),
    ("Autofine Limited", "industrial area", "Ragwe Close off Lunga Lunga Road, Industrial Area", [], "britam"),
    ("Axel Body Builders & Engineering", "south airport road", "South Airport Road at the TNT junction, opposite Samax Plaza", ["0722 206 262"], "britam"),
    ("Crystal Motors", "mombasa road", "KPA Road off Mombasa Road near the Inland Container Depot", ["0722 707 124", "0733 707 124", "0787 468 801", "0705 854 445"], "britam"),
    ("Echo Kenya", "kampala road", "Kitui Road off Kampala Road, Industrial Area", ["0722 363 216"], "britam"),
    ("Haji Motors", "mombasa road", "Vision Plaza, off Mombasa Road, inside Hyundai Complex", ["0722 519 008"], "britam"),
    ("Huade Motors", "enterprise road", "Isiolo Road off Enterprise Road", ["0712 504 013", "0713 451 844", "0718 770 375"], "britam"),
    ("Joginder Auto Services", "industrial area", "Butere Road off Dar-es-Salaam Road, Industrial Area", ["0722 510 675", "0734 838 022"], "britam"),
    ("Midland Autocare", "enterprise road", "Busia Road off Enterprise Road, Industrial Area", ["0722 311 794", "0722 230 624"], "britam"),
    ("Motor Care Ltd", "langata", "Langata Road near T-Mall", ["0722 526 160"], "britam"),
    ("Motorworld Fast Fit", "jogoo road", "Jogoo Road, opposite City Stadium", ["0722 820 112", "0733 713 670"], "britam"),
    ("Njuri Motors", "wilson airport", "Wilson Airport, off Langata Road", [], "britam"),
    ("Palm Motors", "enterprise road", "Dakar Road off Enterprise Road", [], "britam"),
    ("Silverano Motors", "lusaka road", "Lusaka Road, Industrial Area", ["0722 704 222"], "britam"),
    ("Shinkansen International", "lusaka road", "Arpee House, Lusaka Road, Industrial Area", ["0722 365 548", "0721 337 893"], "britam"),
    ("Stantech Motors", "mombasa road", "Shimo la Tewa Road off Mombasa Road", ["0722 410 736", "0722 891 659", "0708 487 611"], "britam"),
    ("Spray Masters", "mombasa road", "Mombasa Road", ["0722 511 689"], "britam"),
    ("Suba Motors", "eastern bypass", "Eastern Bypass", ["0720 934 446"], "britam"),
    ("Stephens Auto Engineering", "industrial area", "Factory Road, opposite City Stadium", ["0722 520 075"], "britam"),
    ("Unity Auto Garage", "kampala road", "Kampala Road, Industrial Area", ["0722 328 722"], "britam"),
    ("VAS Auto Centre", "likoni road", "Lodiani Road off Likoni Road", ["0722 629 782", "0722 376 640"], "britam"),
    ("Zhong Shun Motors", "industrial area", "Nanyuki Road, Industrial Area", ["0731 813 317", "0751 621 714"], "britam"),
    ("Dalex Motors", "lusaka road", "Chepkorio Road off Lusaka Road", ["0721 607 563"], "britam"),
    ("Bhatti Panel Beaters", "lusaka road", "Chepkorio Road off Lusaka Road", ["0721 234 175"], "britam"),
    ("Motor Lab Motors", "baba dogo", "Baba Dogo Road, Ruaraka", ["0701 328 989"], "cic"),
    ("Mercantile Enterprises", "doonholm", "Doonholm, off Outer Ring Road", ["0722 918 028"], "cic"),
    ("Jamii Autocare", "ngong road", "Ngong Road opposite the Baptist church", ["0722 582 296"], "cic"),
    ("Motor Mania Ltd", "industrial area", "Dunga Close off Dunga Road, Industrial Area", ["0736 518 224"], "cic"),
    ("Sheikh Motors", "karen", "Langata South Road, Karen", ["0722 726 786"], "cic"),
    ("Concorde Motors", "lavington", "James Gichuru Road, Lavington", ["0722 905 338", "0733 663 461"], "cic"),
    ("Apex Motors", "doonholm", "Doonholm roundabout, next to EA Hydraulics", ["0722 817 799"], "cic"),
    ("Super Touch", "enterprise road", "Changamwe Road off Enterprise Road", ["0720 895 555", "0732 895 555", "0722 759 310"], "cic"),
    ("Freben Ltd", "mombasa road", "Shimo la Tewa Road", ["0721 673 847"], "cic"),
    ("Top Quality Auto", "thika road", "Thika Road, next to Crescent Petrol Station", [], "cic"),
    ("West Fit Motors", "dagoretti", "Kikuyu Road, next to Dagoretti Shell Petrol Station", ["0722 236 728"], "cic"),
    ("Wilter Auto Enterprises", "thika road", "Thika Road, behind Mountain Mall", [], "cic"),
    ("Motorzone Auto Repair", "ngong road", "Ngong Road, opposite War Memorial Cemetery, behind Kenol", ["0786 624 846", "0713 056 010"], "cic"),
    ("Roverlane Motors", "ngong road", "Ngong Road near the show grounds", ["0721 810 014"], "cic"),
    ("Chamwa Motors", "ngong road", "Ngong Road near the show grounds", ["0721 273 818", "0720 203 636"], "cic"),
    ("Race Auto", "mombasa road", "Mombasa Road near City Cabanas", ["0729 097 777"], "cic"),
    ("Access Panel", "jogoo road", "Off Jogoo Road near Uchumi centre", ["0722 328 603"], "cic"),
    ("Automotive Solutions", "enterprise road", "Junction of Road A and Enterprise Road", ["0735 401 752", "0722 203 858"], "cic"),
    ("All Auto Service", "industrial area", "Factory Street off Commercial Street, Industrial Area", ["0720 634 448", "0720 819 356"], "cic"),
    ("DAC Motors", "industrial area", "Wajir Road, Industrial Area", ["0720 669 731"], "cic"),
    ("Golden Auto Centre", "industrial area", "Butere Road off Dar-es-Salaam Road, Industrial Area", [], "cic"),
    ("Auto Centre Garage", "buruburu", "Buruburu", ["0722 563 229"], "britam"),
    ("TJ & U Garage", "buruburu", "Buruburu", ["0721 222 585"], "britam"),
    ("Thika Automobile Services", "thika", "Muindi Mbingu Street, Thika", ["0720 240 985"], "britam"),
    ("Auto Devine Garage", "thika", "Thika Town", ["0722 312 800"], "britam"),
    ("Jaffrey Auto", "mombasa", "Mombasa Town", ["0722 367 441"], "britam"),
    ("Peter Motor Works", "majengo", "Kingorani, Majengo, Mombasa", ["0722 629 387"], "britam"),
    ("Top Works Garage", "mombasa", "Kisimani, Kilifi Road, Mombasa", ["0722 673 181", "0725 852 085"], "britam"),
    ("Kisauni Motors", "kisauni", "Kisauni, Mombasa", ["0720 472 749"], "britam"),
    ("Liya Motors Engineering Works", "changamwe", "Changamwe, Mombasa", [], "cic"),
    ("Shine International Garage", "nakuru", "Nakuru Town", ["0722 580 544", "0721 664 048"], "britam"),
    ("Kamaus Garage", "nakuru", "Nakuru Town", ["0722 709 199"], "britam"),
    ("Sahota Body Works", "nakuru", "Nakuru Town", [], "cic"),
    ("Naivaboch", "naivasha", "Naivasha", ["0721 212 091"], "britam"),
    ("Khalsa Motors", "kisumu", "Kisumu", [], "britam"),
    ("Harmony Motors", "kisumu", "Kisumu", ["0727 577 941"], "britam"),
    ("Padam Engineering Works", "kisumu", "Kisumu", [], "cic"),
    ("Autocraft (A) Ltd", "eldoret", "Eldoret", [], "britam"),
    ("Aman Ventures", "eldoret", "Eldoret", ["0722 727 476", "0712 209 167"], "britam"),
    ("Dalima Motors", "eldoret", "Eldoret", ["0726 591 144", "0720 695 548"], "britam"),
    ("Multitech Autobody", "eldoret", "Eldoret", ["0733 777 505", "0723 646 444"], "britam"),
    ("Autospin", "nyeri", "Kingongo, Nyeri Town", ["0722 794 684"], "britam"),
    ("Walker Automech Garage", "meru", "Off Kenyatta Avenue, Meru Town", ["0723 660 391", "0733 222 590"], "britam"),
    ("Racy Auto Garage", "embu", "Embu Town", ["0723 859 216"], "britam"),
    ("Mutech Motors & Civil Engineering", "muranga", "Murang'a Town", ["0722 712 141"], "britam"),
    ("Shuttle Auto Garage", "nanyuki", "Nanyuki", ["0721 796 913"], "britam"),
    ("Altons Automart", "kitui", "Kitui", ["0727 246 467"], "britam"),
    ("Rangi Mbili Garage", "kisii", "Kisii", ["0722 492 414"], "britam"),
    ("Ndwigas Auto Garage", "kitale", "Kitale Back Street", ["0722 834 809"], "britam"),
]


def build_seed_rows() -> List[dict]:
    rows = []
    for i, (name, area, address, phones, src) in enumerate(_RAW, start=1):
        lat, lng, town = AREAS[area]
        rows.append({
            "shop_id": f"RS{i:03d}",
            "name": name,
            "location": address if town.lower() in address.lower() else f"{address}, {town}",
            "town": town,
            "area": area.title(),
            "latitude": lat,
            "longitude": lng,
            "phone": _phones(*phones),
            "source": "Britam garage list" if src == "britam" else "CIC approved panel list",
            "source_url": SOURCES[src],
        })
    return rows
