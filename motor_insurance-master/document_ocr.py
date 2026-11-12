"""
OCR + structured field extraction for claim-supporting documents -- police
abstracts, ID documents and garage quotes (Motor), and invoices, packing
lists, bills of lading, delivery notes, survey reports and master statements
(Marine Cargo/Hull/Goods in Transit) -- uploaded by either the member/
claimant or the assessor/analyst.

Uses the same vision model already relied on for damage-photo analysis
(service.py's PhotoAnalysisService, via ollama_client.py -> the XeAI
Gateway) instead of a dedicated OCR engine like Tesseract -- the devserver
has no sudo access and the Tesseract binary isn't guaranteed to exist
everywhere this runs, whereas the vision model is already a hard dependency
of the rest of the pipeline. A vision LLM reads structured documents
(printed forms, ID cards, quotes, shipping documents) well enough for this
PoC and gives one consistent code path across environments.
"""
import asyncio
import json
import logging
import os
import re
from typing import Any, Dict, List, Union

logger = logging.getLogger(__name__)

OCR_VISION_MODEL = os.environ.get("OLLAMA_VISION_MODEL", "gemma4:26b")

# qwen2.5-vl-7b's total context (prompt + image tokens + output budget) is
# 8192 tokens. A phone photo (often 3000x4000px+) or a PDF page rendered at
# 200dpi (routes.py's /claim-form/extract, ~1650x2340px for A4) blows well
# past that on image tokens alone before the model even sees the prompt --
# confirmed live: a real 2-page scanned claim form failed with "Input length
# (11120) exceeds model's maximum context length (8192)", not caught by any
# existing guard because every prior test used a trivial 1x1px synthetic
# image. Downscaling to a sane max dimension keeps the form's text legible
# (the model reads printed/handwritten forms fine well below full scan
# resolution) while keeping token usage predictable regardless of how the
# image was captured.
_MAX_IMAGE_DIMENSION = 1280
_IMAGE_JPEG_QUALITY = 85


def _downscale_for_vision(image_bytes: bytes) -> bytes:
    try:
        from io import BytesIO
        from PIL import Image

        img = Image.open(BytesIO(image_bytes))
        img.load()
        if img.mode not in ("RGB", "L"):
            img = img.convert("RGB")
        elif img.mode == "L":
            img = img.convert("RGB")
        w, h = img.size
        longest = max(w, h)
        if longest > _MAX_IMAGE_DIMENSION:
            scale = _MAX_IMAGE_DIMENSION / longest
            img = img.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
        out = BytesIO()
        img.save(out, format="JPEG", quality=_IMAGE_JPEG_QUALITY)
        return out.getvalue()
    except Exception as e:
        # Never let a resize failure (corrupt/unusual image) block the
        # extraction -- fall back to the original bytes and let the vision
        # call itself succeed or fail on its own terms.
        logger.warning(f"Image downscale failed, sending original bytes: {e}")
        return image_bytes

_PROMPTS = {
    "police_abstract": """
You are extracting data from a photo of a Kenyan police abstract / occurrence
book (OB) report related to a motor accident claim.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "ob_number": "the OB/abstract number, or null if not visible",
        "police_station": "the station name, or null",
        "date_reported": "date reported to police (YYYY-MM-DD if determinable), or null",
        "incident_date": "date of the incident itself if stated separately, or null",
        "complainant_name": "name of the person who reported, or null",
        "incident_summary": "one sentence summarizing what the document says happened, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
    "id_document": """
You are extracting data from a photo of a Kenyan national ID card or driving
licence submitted as identity verification for a motor insurance claim.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "full_name": "the name printed on the document, or null",
        "id_number": "the ID/licence number, or null",
        "date_of_birth": "YYYY-MM-DD if determinable, or null",
        "document_type_detected": "national_id / driving_licence / other"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
    "garage_quote": """
You are extracting data from a photo of a garage/repair shop's repair quote
or invoice submitted as part of a motor insurance claim.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "garage_name": "the garage/shop name, or null",
        "total_amount": "the total quoted amount as a number (KES), or null",
        "parts_and_labour_items": ["short description of each line item listed"],
        "quote_date": "YYYY-MM-DD if determinable, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
    "claim_form": """
You are extracting data from photo(s) of a filled-in Old Mutual "Motor Accident Claim Form" -- a
multi-section paper form a policyholder completes by hand and hands (or a claims analyst
receives) to start a motor insurance claim. You may be given multiple page images of the same
form -- combine everything you read across all of them into one JSON result.

The form has four sections. Only extract what is actually filled in -- most forms leave many
fields blank, and a blank field must be null (or an empty array), never guessed or invented.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "a short summary of what the form says, at most 400 characters -- NOT a full transcription; the structured fields below carry the detail",
    "parsed_fields": {{
        "policy_no": "policy number from Section A, or null",
        "branch": "branch name, or null",
        "cover_type": "Comprehensive / TPF&T / TPO -- whichever box is ticked, or null",
        "insured_full_name": "the insured's full name (combine surname/middle/first, or the registered company name), or null",
        "insured_id_no": "ID or passport number, or null",
        "insured_phone": "best phone number given (mobile preferred over office/residential), or null",
        "insured_email": "email address, or null",
        "insured_address": "postal or physical address, or null",
        "vehicle_make": "vehicle make, or null",
        "vehicle_model": "vehicle model, or null",
        "vehicle_year": "year of manufacture, or null",
        "vehicle_reg_no": "registration number, or null",
        "registered_owner_name": "name and address of registered owner if different from the insured, or null",
        "accident_date": "date of the accident, YYYY-MM-DD if determinable, or null",
        "accident_time": "time of the accident as written (include am/pm), or null",
        "accident_place": "place the accident occurred, or null",
        "road_surface": "type of road surface, or null",
        "weather_condition": "wet or dry / weather described, or null",
        "damage_description": "the 'state briefly apparent damage' free-text answer, or null",
        "repairer_name": "repairer's name, or null",
        "repairer_address": "repairer's address, or null",
        "repairer_phone": "repairer's phone number, or null",
        "estimated_repair_cost": "the 'Estimated repair cost' figure in Section C as a plain number of Kenya shillings (digits only, no currency or commas), or null",
        "vehicle_still_in_use": true/false/null,
        "police_involved": true/false/null,
        "police_station": "police station named, or null",
        "police_constable_number": "constable number given, or null",
        "third_party_vehicles": [
            {{"owner_name": "...", "reg_no": "...", "insurer": "..."}}
        ],
        "third_party_property_damaged": [
            {{"owner_name": "...", "property_damaged": "..."}}
        ],
        "persons_injured": [
            {{"name": "...", "relationship_to_insured": "...", "apparent_injuries": "..."}}
        ],
        "witnesses": [
            {{"name": "...", "address": "..."}}
        ],
        "driver_name": "the driver's name from Section D (may be the same as the insured), or null",
        "driver_relationship_to_insured": "e.g. 'self', 'employee', 'family member', or null",
        "driver_employed_by_insured": true/false/null,
        "driver_had_permission": true/false/null,
        "driver_to_blame": true/false/null,
        "driver_admitted_liability": true/false/null,
        "driver_licence_number": "driver's licence number, or null",
        "driver_statement": "the free-text 'STATEMENT BY DRIVER' narrative from Section B, or null",
        "owner_statement": "the free-text 'STATEMENT BY OWNER/INSURED' narrative from Section D, or null",
        "declaration_date": "the date the form was signed, YYYY-MM-DD if determinable, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness/handwriting issues, empty string if none"
}}
""",
    "invoice": """
You are extracting data from a photo of a commercial invoice submitted as part
of a Marine Cargo or Goods in Transit insurance claim.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "invoice_number": "the invoice number, or null",
        "invoice_date": "YYYY-MM-DD if determinable, or null",
        "seller_name": "the seller/exporter name, or null",
        "buyer_name": "the buyer/consignee name, or null",
        "commodity_description": "description of the goods, or null",
        "quantity": "the total quantity of units/cartons/items invoiced, as a plain number (no units), or null",
        "quantity_unit": "the unit the quantity is counted in (e.g. cartons, units, kg), or null",
        "total_amount": "the total invoiced value as a number, or null",
        "currency": "the currency code/symbol shown (e.g. USD, KES), or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
    "packing_list": """
You are extracting data from a photo of a packing list submitted as part of a
Marine Cargo or Goods in Transit insurance claim -- it itemizes exactly what
was packed for shipment, separate from the commercial invoice's pricing.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "reference_number": "the packing list's own reference/number, or null",
        "commodity_description": "description of the goods, or null",
        "quantity": "the total quantity of units/cartons/items listed, as a plain number (no units), or null",
        "quantity_unit": "the unit the quantity is counted in (e.g. cartons, units, kg), or null",
        "container_number": "the shipping container number, or null",
        "seal_number": "the container seal number shown, or null",
        "gross_weight_kg": "total gross weight in kg as a number, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
    "bill_of_lading": """
You are extracting data from a photo of a bill of lading or air waybill
submitted as part of a Marine Cargo insurance claim -- the transport
document/contract of carriage.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "bl_number": "the bill of lading / waybill number, or null",
        "shipper_name": "the shipper/exporter name, or null",
        "consignee_name": "the consignee name, or null",
        "vessel_name": "the carrying vessel or flight/conveyance name, or null",
        "port_of_loading": "the origin port/airport, or null",
        "port_of_discharge": "the destination port/airport, or null",
        "container_number": "the shipping container number, or null",
        "seal_number": "the container seal number shown, or null",
        "quantity": "the total quantity of units/cartons/items shown, as a plain number (no units), or null",
        "quantity_unit": "the unit the quantity is counted in (e.g. cartons, units, kg), or null",
        "issue_date": "YYYY-MM-DD if determinable, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
    "delivery_note": """
You are extracting data from a photo of a delivery note, gate pass, tally
sheet or weighbridge record submitted as part of a Marine Cargo or Goods in
Transit insurance claim -- it records what was actually handed over/received
at a handover point, which is what gets compared against the invoice/packing
list to find a shortage.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "reference_number": "the delivery note / gate pass number, or null",
        "delivery_date": "YYYY-MM-DD if determinable, or null",
        "quantity": "the quantity actually delivered/received/tallied, as a plain number (no units), or null",
        "quantity_unit": "the unit the quantity is counted in (e.g. cartons, units, kg), or null",
        "container_number": "the shipping container number, or null",
        "seal_number": "the container seal number recorded AT THIS handover point, or null",
        "seal_intact": "true if the record states the seal was intact/unbroken at this point, false if broken/tampered, null if not stated",
        "received_by": "name of the person who signed for/received the goods, or null",
        "delivered_by": "name of the driver/transporter who delivered, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
    "survey_report": """
You are extracting data from a photo of a marine surveyor's report submitted
as part of a Marine Hull or Marine Cargo insurance claim -- an independent
inspection of the vessel or cargo condition/damage.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "surveyor_name": "the surveyor's name, or null",
        "surveyor_contact": "a phone number or other contact detail for the surveyor, or null",
        "survey_date": "YYYY-MM-DD if determinable, or null",
        "vessel_or_shipment_reference": "the vessel ID/name or shipment reference the survey concerns, or null",
        "findings_summary": "one or two sentences summarizing what the surveyor found (damage/shortage/condition), or null",
        "quantity_shortage": "if the survey states a shortage quantity, that number, or null",
        "cause_stated": "the cause the surveyor attributes the loss to, if stated -- report exactly what is written, do not infer, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
    "master_statement": """
You are extracting data from a photo of a vessel master's or ship operator's
written statement submitted as part of a Marine Hull insurance claim,
describing what happened during the incident.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "master_name": "the master/operator's name, or null",
        "vessel_reference": "the vessel name/ID referenced, or null",
        "statement_date": "YYYY-MM-DD if determinable, or null",
        "incident_summary": "one or two sentences summarizing what the master says happened, or null",
        "reported_cause": "the cause the master attributes the incident to, as written -- do not infer beyond what's stated, or null",
        "actions_taken": "any actions the master says were taken (e.g. moved to safe anchorage), or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
    "marine_hull_claim_form": """
You are extracting data from photo(s) of a filled-in Marine Hull insurance claim form (e.g. a
"Commercial Hull Claim Form") -- a paper form covering the insured, the vessel, and the
loss/incident circumstances, filled in by hand. You may be given multiple page images of the same
form -- combine everything you read across all of them into one JSON result. Real-world templates
vary in layout between insurers, so extract by MEANING (what the field is asking), not by exact
position on any one template.

Only extract what is actually filled in -- most forms leave many fields blank, and a blank field
must be null (or an empty array), never guessed or invented.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "a short summary of what the form says, at most 400 characters -- NOT a full transcription; the structured fields below carry the detail",
    "parsed_fields": {{
        "insured_name": "the insured's name, or null",
        "insured_address": "the insured's address, or null",
        "insured_contact_numbers": "phone number(s) given (business/private/mobile), or null",
        "vessel_name": "name of the vessel, or null",
        "vessel_make": "make/builder of the hull, or null",
        "vessel_model_no": "model number, or null",
        "vessel_year_built": "year built, or null",
        "vessel_reg_or_serial_no": "registration or serial number, or null",
        "vessel_construction": "hull construction material (e.g. fibreglass, wood, steel), or null",
        "vessel_hull_length_or_motor_hp": "hull length or motor horsepower as written, or null",
        "vessel_date_purchased": "date the vessel was purchased, YYYY-MM-DD if determinable, or null",
        "equipment_description": "description of equipment/sails listed, or null",
        "vessel_financially_encumbered": true/false/null,
        "finance_company_name": "name/address of the finance company if encumbered, or null",
        "incident_date": "date of the loss/incident, YYYY-MM-DD if determinable, or null",
        "incident_time": "time of the loss/incident as written (include am/pm), or null",
        "vessel_speed_at_incident": "speed of the vessel as written, or null",
        "incident_location": "where the loss/incident occurred, or null",
        "vessel_purpose": "what the vessel was being used for, or null",
        "person_in_control_name": "name of the person in control of the vessel at the time, or null",
        "person_in_control_address": "their address, or null",
        "person_in_control_age": "their age, or null",
        "skippers_licence_no": "skipper's licence number, or null",
        "skippers_licence_expiry": "licence expiry date, YYYY-MM-DD if determinable, or null",
        "witness_name": "name of any independent witness, or null",
        "witness_address": "witness address, or null",
        "loss_narrative": "the free-text account of how the loss/damage occurred (wind direction, tide, course, weather), or null",
        "diagram_description": "if the form includes a hand-drawn or sketched diagram of the incident (course/heading arrows, wind direction, point of impact, hazard position), describe in one or two sentences what it depicts -- e.g. compass directions or relative positions actually drawn/labelled. This is a description of a sketch, not a measured fact -- don't state a heading with more precision or certainty than the diagram itself shows. Null if there's no diagram.",
        "inferred_sea_state": "Classify the sea state AT THE TIME OF THE INCIDENT by picking exactly ONE of these five option strings, copied verbatim -- never a description of the weather itself: 'Calm', 'Slight', 'Moderate', 'Rough', 'Very rough / storm'. A strong wind gust or storm language in the narrative implies 'Rough' or 'Very rough / storm'; calm/gentle wording implies 'Calm' or 'Slight'. Return null only if the narrative gives no weather/sea information at all -- otherwise always map to the closest of these five, never invent a sixth option or return the narrative text itself.",
        "inferred_vessel_heading": "Classify the vessel's heading/course by picking exactly ONE of these eight option strings, copied verbatim -- never a description of the diagram or narrative: 'North', 'North-East', 'East', 'South-East', 'South', 'South-West', 'West', 'North-West'. Base this on any course arrow in a diagram or directional wording in the narrative (e.g. 'heading into the harbour to the north-east' implies 'North-East'). Return null only if no direction is discernible at all -- otherwise map to the closest compass point, never return a caption or description instead of one of these eight words.",
        "inferred_point_of_impact": "Classify where the vessel was struck/made contact by picking exactly ONE of these five option strings, copied verbatim -- never a description: 'Bow', 'Stern', 'Port side', 'Starboard side', 'Amidships'. Map compound descriptions to the single closest option (e.g. 'starboard bow damage' -> 'Bow', since the point of contact is at the front of the vessel, not because it mentions the starboard side). Return null only if the narrative says nothing about where contact occurred.",
        "inferred_damage_location": "Classify whether the described damage is above or below the waterline by picking exactly ONE of these three option strings, copied verbatim: 'Above waterline', 'Below waterline', 'Both'. A hull/bow strike on submerged debris implies 'Below waterline' even if not stated explicitly, since that's where a hull-to-object strike physically occurs. Return null only if the narrative gives no basis at all to judge this.",
        "inferred_loss_type": "Classify the loss type by picking exactly ONE of these seven option strings, copied verbatim -- never a description: 'Collision', 'Contact with fixed object (quay, jetty, pier)', 'Grounding or stranding', 'Machinery damage', 'Fire', 'Storm damage', 'Heavy weather and contact damage'. A vessel striking another vessel or a submerged/floating object while under way is 'Collision'; striking a quay wall, jetty, pier, breakwater or piling is 'Contact with fixed object (quay, jetty, pier)'; running onto a reef/sandbar/seabed is 'Grounding or stranding'; engine/mechanical failure is 'Machinery damage'. Return null only if the narrative gives no basis at all to judge this.",
        "vessel_inspection_address": "address where the vessel can be inspected, or null",
        "reported_to_police": true/false/null,
        "police_station": "police station named, or null",
        "police_officer": "police officer named, or null",
        "police_report_date": "date reported to police, YYYY-MM-DD if determinable, or null",
        "police_report_no": "police report/reference number, or null",
        "steps_taken_to_minimise_loss": "free-text description of mitigation steps taken, or null",
        "had_previous_claims": true/false/null,
        "previous_claims_details": "details of previous claims if stated, or null",
        "been_refused_insurance": true/false/null,
        "refused_insurance_details": "details if stated, or null",
        "been_charged_or_convicted": true/false/null,
        "charged_or_convicted_details": "details if stated, or null",
        "other_vessel_owner_name": "owner of the other vessel involved (third party), or null",
        "other_vessel_owner_address": "their address, or null",
        "other_vessel_make": "make of the other vessel's hull, or null",
        "other_vessel_reg_no": "the other vessel's registration number, or null",
        "other_vessel_name": "name of the other vessel, or null",
        "other_vessel_insurer": "the other vessel's insurance company, or null",
        "insured_at_fault": true/false/null,
        "at_fault_reasons": "reasons given for the fault answer, or null",
        "other_vessel_damage_description": "description of damage to the other vessel/motor, or null",
        "estimated_cost_of_repairs": "estimated repair cost as a number, or null",
        "vessel_current_location": "where the vessel currently is, or null",
        "declaration_date": "the date the form was signed, YYYY-MM-DD if determinable, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness/handwriting issues, empty string if none"
}}
""",
    "marine_cargo_claim_form": """
You are extracting data from photo(s) of a filled-in Marine Cargo insurance claim form -- a paper
form covering the insured, consignor/consignee, transport/shipment details, and the loss/damage
circumstances. You may be given multiple page images of the same form -- combine everything you
read across all of them into one JSON result. Real-world templates vary between insurers (some are
detailed multi-section forms with consignor/consignee/transport tables, others are a shorter
numbered-question form) -- extract by MEANING, not by exact position on any one template, and only
populate the fields that are actually relevant to and filled in on the form you were given.

Only extract what is actually filled in -- most forms leave many fields blank, and a blank field
must be null (or an empty array), never guessed or invented.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "a short summary of what the form says, at most 400 characters -- NOT a full transcription; the structured fields below carry the detail",
    "parsed_fields": {{
        "policy_no": "policy/certificate number, or null",
        "claim_no": "claim number if already assigned, or null",
        "insured_name": "the insured's name, or null",
        "insured_address": "the insured's address, or null",
        "insured_contact_person": "named contact person, or null",
        "insured_email": "email address, or null",
        "insured_phone": "best phone number given, or null",
        "consignor_name": "the consignor/shipper's name, or null",
        "consignor_contact_person": "consignor's named contact, or null",
        "consignor_phone": "consignor's phone number, or null",
        "consignee_name": "the consignee's name, or null",
        "consignee_contact_person": "consignee's named contact, or null",
        "consignee_phone": "consignee's phone number, or null",
        "place_of_departure": "place of departure, or null",
        "place_of_arrival": "place of arrival, or null",
        "date_of_departure": "YYYY-MM-DD if determinable, or null",
        "date_of_arrival": "YYYY-MM-DD if determinable, or null",
        "nature_of_goods": "description of the goods/cargo, or null",
        "means_of_transport": "means of transport (e.g. vessel/truck/air), or null",
        "carrier_or_forwarder_name": "name of the carrier/forwarder, or null",
        "value_of_goods": "declared value of goods as a number, or null",
        "packing_description": "how the goods were packed, or null",
        "consignment_note_no": "consignment note number, or null",
        "consignment_note_date": "YYYY-MM-DD if determinable, or null",
        "date_goods_reached_destination": "YYYY-MM-DD if determinable, or null",
        "date_delivery_taken": "date delivery was taken at final destination, YYYY-MM-DD if determinable, or null",
        "reason_for_delay": "reasons for any delay in taking delivery, or null",
        "loss_address": "address at which the loss/damage occurred (for the shorter-form variant), or null",
        "incident_date": "date of loss, YYYY-MM-DD if determinable, or null",
        "damage_visible_on_arrival": true/false/null,
        "notice_of_loss_date": "YYYY-MM-DD if determinable, or null",
        "notice_of_loss_place": "place notice of loss was given, or null",
        "damage_description": "description of the damage, or null",
        "cause_of_loss": "the cause of loss stated, or null",
        "inferred_loss_type": "Classify the loss type by picking exactly ONE of these six option strings, copied verbatim -- never a description: 'Water damage', 'Shortage or non-delivery', 'Breakage', 'Temperature damage', 'Theft', 'General average'. Match the damage/cause description to the closest option (e.g. wet/water-stained cargo is 'Water damage'; a quantity discrepancy against the manifest is 'Shortage or non-delivery'). Return null only if the form gives no basis at all to judge this.",
        "type_and_extent_of_loss": "type and extent of loss as written, or null",
        "location_of_damaged_goods": "current location of the damaged goods, or null",
        "loss_narrative": "free-text description of how the loss/damage occurred (shorter-form variant), or null",
        "steamer_survey_or_open_delivery": "whether a steamer survey was held or open delivery taken, or null",
        "written_notice_sent_to_carrier": true/false/null,
        "notice_to_carrier_reasons": "reasons given if no written notice was sent, or null",
        "previously_suffered_loss": true/false/null,
        "previous_loss_details": "description of previous claims/losses if stated, or null",
        "theft_reported_to_police": true/false/null,
        "theft_not_reported_reason": "reason given if not reported, or null",
        "police_report_when_where": "when/where reported to police, or null",
        "police_reference_no": "police reference number, or null",
        "sole_owner_of_property": true/false/null,
        "other_parties_particulars": "particulars of other parties with an interest, if not sole owner, or null",
        "insured_under_other_policy": true/false/null,
        "other_policy_particulars": "particulars of the other policy if stated, or null",
        "total_claim_amount": "the total claimed amount as a number, or null",
        "beneficiary_name_address": "name and address of the payment beneficiary, or null",
        "bank_name_and_account_no": "bank name/address and account number for payment, or null",
        "declaration_date": "the date the form was signed, YYYY-MM-DD if determinable, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness/handwriting issues, empty string if none"
}}
""",
    "goods_in_transit_claim_form": """
You are extracting data from photo(s) of a filled-in Goods In Transit (GIT) insurance claim form
-- a paper form covering the insured, the goods lost/damaged in transit, and whether the claimant
is filing as the owner of the goods or as the carrier who transported them. You may be given
multiple page images of the same form -- combine everything you read across all of them into one
JSON result.

Only extract what is actually filled in -- most forms leave many fields blank (including entire
sections, since a form usually has either the OWNER section or the CARRIER section filled in, not
both), and a blank field must be null (or an empty array), never guessed or invented.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "a short summary of what the form says, at most 400 characters -- NOT a full transcription; the structured fields below carry the detail",
    "parsed_fields": {{
        "insured_name": "the insured's name, or null",
        "insured_address": "the insured's address, or null",
        "insured_phone": "telephone number, or null",
        "insured_email": "email address, or null",
        "policy_no": "policy number, or null",
        "incident_date": "date of loss, YYYY-MM-DD if determinable, or null",
        "incident_time": "time of loss as written, or null",
        "goods_description": "the short free-text description of the goods concerned near the top of the form (a single string, NOT the itemized table -- that goes in goods_lost_or_damaged below), or null",
        "number_of_packages": "number of packages, as a number, or null",
        "total_weight": "total weight as written, or null",
        "packing_description": "how the goods were packed, or null",
        "other_goods_in_consignment": "nature/value of the other goods if this was only part of a consignment, or null",
        "dispatch_address": "address from where the goods were dispatched, or null",
        "dispatch_date": "YYYY-MM-DD if determinable, or null",
        "consignee_names_addresses": "names and addresses of consignees, or null",
        "loss_narrative": "free-text circumstances of the loss or damage, or null",
        "inferred_loss_type": "Classify the loss type by picking exactly ONE of these six option strings, copied verbatim -- never a description: 'Collision or overturning', 'Theft or hijacking', 'Shortage', 'Wet damage', 'Loading or unloading damage', 'Temperature damage'. A forced entry / seal tampering / stolen goods narrative is 'Theft or hijacking'; a road accident is 'Collision or overturning'. Return null only if the circumstances give no basis at all to judge this.",
        "reported_to_police": true/false/null,
        "police_officer_or_station": "officer/station details, or null",
        "police_date_advised": "YYYY-MM-DD if determinable, or null",
        "other_vehicle_owner_name": "name of the owner of another vehicle involved, or null",
        "other_vehicle_owner_address": "their address, or null",
        "other_vehicle_insurer_name": "their insurer's name, or null",
        "other_vehicle_insurer_address": "their insurer's address, or null",
        "witnesses": ["names and addresses of any witnesses listed"],
        "filing_as": "'owner' or 'carrier' -- whichever section of the form is filled in, or null if unclear",
        "owner_transport_method": "how and by whom the goods were transported (owner section), or null",
        "owner_advised_carrier_of_loss": true/false/null,
        "owner_advised_date": "YYYY-MM-DD if determinable, or null",
        "owner_carrier_insurer_contact": "name/contact number of the carrier's insurer (owner section), or null",
        "carrier_goods_owner_names_addresses": "names/addresses of the owners of the goods (carrier section), or null",
        "carrier_carried_for": "for whom the goods were carried (carrier section), or null",
        "carrier_client_insurer_contact": "name/contact of that client's insurer (carrier section), or null",
        "carrier_contractor_type": "'sub-contractor' or 'principle contractor', or null",
        "carrier_number_of_vehicles": "number of vehicles concerned, as a number, or null",
        "carrier_vehicle_security": "how the vehicle was secured if unattended, or null",
        "carrier_goods_sound_on_receipt": true/false/null,
        "carrier_checked_by_driver": true/false/null,
        "carrier_loaded_by_employees": true/false/null,
        "carrier_unloaded_by_employees": true/false/null,
        "carrier_consignee_accepted_delivery": true/false/null,
        "carrier_receipt_given": true/false/null,
        "carrier_claim_made_against_by_owner": true/false/null,
        "carrier_date_claim_received": "YYYY-MM-DD if determinable, or null",
        "goods_lost_or_damaged": [
            {{"description": "...", "quantity": "...", "value": "..."}}
        ],
        "total_claim_value": "the total value claimed as a number, or null",
        "inspection_address": "address where the damaged goods can be inspected, or null",
        "declaration_date": "the date the form was signed, YYYY-MM-DD if determinable, or null"
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness/handwriting issues, empty string if none"
}}
""",
    "other": """
You are extracting data from a photo of a supporting document submitted as
part of an insurance claim. The document type is not known in advance.

Return ONLY valid JSON -- no text outside the JSON block.

{{
    "raw_text": "the full text visible on the document, transcribed as accurately as possible",
    "parsed_fields": {{
        "apparent_document_type": "your best guess at what kind of document this is",
        "key_details": ["short bullet points of any names, numbers, dates, or amounts visible"]
    }},
    "extraction_confidence": 0-100,
    "document_appears_genuine": true/false,
    "quality_notes": "one sentence on legibility/completeness issues, empty string if none"
}}
""",
}


def _strip_code_fence(text: str) -> str:
    match = re.search(r"\{.*\}", text, re.DOTALL)
    return match.group(0) if match else text


_GATEWAY_MAX_IMAGES_PER_CALL = 2  # qwen2.5-vl-7b's hard per-request limit, via the XeAI Gateway


def _merge_extractions(chunk_results: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Combines per-batch extraction results (see extract_document_data) into
    one, for documents that needed more than one vision call because they
    have more pages than the gateway allows per request.

    - raw_text: concatenated in page order.
    - parsed_fields: list-valued fields (witnesses, third-party vehicles,
      etc.) are concatenated across batches, since different pages
      genuinely list different people/vehicles; scalar fields take the
      first non-empty value found, in page order (the form's own field
      order means the "real" answer for a given field almost always
      appears on one specific page, not several conflicting ones).
    - extraction_confidence: the minimum across batches -- a multi-page
      result is only as trustworthy as its worst-read page.
    - document_appears_genuine: False if any batch says False, True only if
      every batch says True, else None (inconclusive).
    - quality_notes: distinct non-empty notes joined together.
    """
    if len(chunk_results) == 1:
        return chunk_results[0]

    merged_fields: Dict[str, Any] = {}
    for cr in chunk_results:
        for k, v in (cr.get("parsed_fields") or {}).items():
            if isinstance(v, list):
                # A field the schema declares as a list can still come back
                # as a bare string from one batch and a real list from
                # another -- the model isn't perfectly consistent across
                # separate calls on the same document. Coerce rather than
                # crash (confirmed live: '<prior string>'.extend(...) raised
                # AttributeError on a real 3-page form, discarding the
                # entire extraction via the caller's except-all).
                if not isinstance(merged_fields.get(k), list):
                    merged_fields[k] = []
                merged_fields[k].extend(item for item in v if item not in merged_fields[k])
            elif isinstance(merged_fields.get(k), list):
                # This key has already been established as list-shaped by an
                # earlier batch (even an empty list) -- don't let a later
                # batch's stray scalar answer for the same key flip it back,
                # which would crash a subsequent list-batch's .extend() above.
                pass
            elif k not in merged_fields or merged_fields[k] in (None, "", []):
                if v not in (None, "", []):
                    merged_fields[k] = v
                elif k not in merged_fields:
                    merged_fields[k] = v

    genuine_flags = [cr.get("document_appears_genuine") for cr in chunk_results]
    if any(g is False for g in genuine_flags):
        genuine = False
    elif all(g is True for g in genuine_flags):
        genuine = True
    else:
        genuine = None

    notes = [cr.get("quality_notes", "") for cr in chunk_results if cr.get("quality_notes")]

    return {
        "raw_text": "\n\n".join(cr.get("raw_text", "") for cr in chunk_results if cr.get("raw_text")),
        "parsed_fields": merged_fields,
        "extraction_confidence": min((cr.get("extraction_confidence", 0) for cr in chunk_results), default=0),
        "document_appears_genuine": genuine,
        "quality_notes": " / ".join(dict.fromkeys(notes)),
    }


_FIXED_STRUCTURE_RE = re.compile(r"\b(quay|quayside|jetty|pier|breakwater|piling|pilings|wharf|dock wall|harbour wall|sea ?wall)\b", re.I)
_NO_OTHER_VESSEL_RE = re.compile(r"\bno other (vessel|boat|ship|craft)\b|\bnot involv", re.I)
_OTHER_VESSEL_FIELDS = ("other_vessel_owner_name", "other_vessel_make", "other_vessel_reg_no", "other_vessel_name", "other_vessel_insurer")
_BLANKISH = {"", "n/a", "na", "none", "nil", "-", "null"}


def _correct_hull_loss_type(fields: Dict[str, Any]) -> None:
    """The small vision model sometimes files "bow struck the quay wall" under
    Collision. A strike on a fixed structure with no other vessel named is
    'Contact with fixed object', which routes to the right reconstruction
    (a Collision with nothing to collide with has none)."""
    if fields.get("inferred_loss_type") not in (None, "", "Collision"):
        return
    narrative = str(fields.get("loss_narrative") or "")
    if not _FIXED_STRUCTURE_RE.search(narrative) and not _FIXED_STRUCTURE_RE.search(str(fields.get("incident_location") or "")):
        return
    other_named = any(
        str(fields.get(k) or "").strip().lower().split(" - ")[0] not in _BLANKISH and not _NO_OTHER_VESSEL_RE.search(str(fields.get(k) or ""))
        for k in _OTHER_VESSEL_FIELDS
    )
    if other_named:
        return
    fields["inferred_loss_type"] = "Contact with fixed object (quay, jetty, pier)"


async def extract_document_data(
    image_data: Union[bytes, List[bytes]], filename: str, document_type: str
) -> Dict[str, Any]:
    """
    OCR + structured extraction for a document. Accepts either a single
    image or a list of images (multi-page forms, e.g. the claim form, up to
    8 pages -- see routes.py's page-count check).

    The vision model behind this (qwen2.5-vl-7b, via the XeAI Gateway) caps
    at 2 images per request, unlike the old dedicated Ollama vision model
    this used to call -- a document with more pages than that is split into
    batches of 2, extracted separately, and merged (see _merge_extractions)
    rather than silently truncated to its first 2 pages.

    Never raises -- returns extraction_confidence=0 and an "error" key on
    failure, so a flaky gateway call degrades to "document stored with no
    extracted data" rather than blocking the claim submission it's
    attached to.
    """
    document_type = document_type if document_type in _PROMPTS else "other"
    prompt = _PROMPTS[document_type]
    raw_images = image_data if isinstance(image_data, list) else [image_data]
    images = [_downscale_for_vision(img) for img in raw_images]
    batches = [images[i:i + _GATEWAY_MAX_IMAGES_PER_CALL] for i in range(0, len(images), _GATEWAY_MAX_IMAGES_PER_CALL)] or [[]]

    try:
        from ollama_client import generate

        # The full-claim-form schemas (Motor and the three Marine claim-form
        # types) each have ~30-40 fields plus nested arrays -- the client's
        # default 1024-token cap truncates it mid-JSON-string (confirmed
        # live: json.loads raised "Unterminated string" on a real extraction
        # attempt), so they get a much larger budget than the other,
        # smaller document schemas need.
        _LARGE_SCHEMAS = {"claim_form", "marine_hull_claim_form", "marine_cargo_claim_form", "goods_in_transit_claim_form"}
        num_predict = 4096 if document_type in _LARGE_SCHEMAS else None

        chunk_results = []
        for batch in batches:
            response_text = await asyncio.to_thread(
                generate, prompt, model=OCR_VISION_MODEL, images=batch,
                json_mode=True, timeout=120, num_predict=num_predict,
            )
            parsed = json.loads(_strip_code_fence(response_text))
            chunk_results.append({
                "raw_text": parsed.get("raw_text", "") or "",
                "parsed_fields": parsed.get("parsed_fields", {}) or {},
                "extraction_confidence": parsed.get("extraction_confidence", 0),
                "document_appears_genuine": parsed.get("document_appears_genuine"),
                "quality_notes": parsed.get("quality_notes", ""),
            })

        merged = _merge_extractions(chunk_results)
        raw_text = merged["raw_text"]
        parsed_fields = merged["parsed_fields"]
        if document_type == "marine_hull_claim_form":
            _correct_hull_loss_type(parsed_fields)
        confidence = merged["extraction_confidence"]
        fields_populated = any(v not in (None, "", [], {}) for v in parsed_fields.values())

        # Sanity guard: a blank/unreadable image can make the vision model
        # echo its own prompt instructions back as "raw_text" while still
        # self-reporting high confidence (seen in testing with a blank
        # image). Don't trust the model's own confidence score when it
        # extracted nothing structured -- and don't pass prompt-echo through
        # as if it were real document text, since that's actively misleading
        # to a reviewer who trusts a "100% confidence" result.
        if not fields_populated:
            confidence = 0
            if prompt.strip()[:80] in raw_text:
                raw_text = ""

        return {
            "document_type": document_type,
            "raw_text": raw_text,
            "parsed_fields": parsed_fields,
            "extraction_confidence": confidence,
            "document_appears_genuine": merged["document_appears_genuine"],
            "quality_notes": merged["quality_notes"],
            "extraction_method": "gateway_vision",
        }
    except Exception as e:
        logger.warning(f"OCR extraction failed for {filename} ({document_type}): {e}")
        return {
            "document_type": document_type,
            "raw_text": "",
            "parsed_fields": {},
            "extraction_confidence": 0,
            "document_appears_genuine": None,
            "quality_notes": "",
            "extraction_method": "failed",
            "error": str(e),
        }


def build_document_evidence_block(documents: list[Dict[str, Any]]) -> str:
    """
    Formats OCR'd document data into a clearly-labeled evidence block to
    prepend to a party's narrative -- same pattern as
    build_structured_intake_block / build_assessor_measurement_block, so
    downstream narrative analysis treats document-extracted facts as
    confirmed evidence rather than something it has to infer from prose.
    """
    if not documents:
        return ""

    lines = ["SUPPORTING DOCUMENTS (OCR-extracted, not narrative inference):"]
    for doc in documents:
        doc_type = doc.get("document_type", "document").replace("_", " ").title()
        fields = doc.get("parsed_fields") or {}
        if not fields and not doc.get("raw_text"):
            lines.append(f"- {doc_type}: uploaded, but text extraction failed or was empty.")
            continue
        field_str = ", ".join(
            f"{k.replace('_', ' ')}: {v}" for k, v in fields.items() if v not in (None, "", [])
        )
        confidence = doc.get("extraction_confidence", 0)
        lines.append(f"- {doc_type} (extraction confidence {confidence}%): {field_str or 'no structured fields extracted'}")

    return "\n".join(lines)
