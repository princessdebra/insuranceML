import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import MemberLayout from "@/layouts/MemberLayout";
import { checkCoverage, getMemberPolicies, createClaim, submitMemberClaim, assessNarrative, ensureOllamaReady, ExtractedIntakeFacts } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { format } from "date-fns";
import { useSpeechToText } from "@/hooks/useSpeechToText";
import { getSessionId, getSessionName } from "@/lib/session";

// Domestic Package claimant intake -- the same conversational-agent shape as
// ClaimChatbot.tsx (streaming bot messages, structured follow-ups after the
// narrative, coverage-check -> claim-creation -> narrative -> photos flow),
// but with Domestic-specific questions instead of driver/other-vehicle ones.
// Kept as its own page rather than another branch inside ClaimChatbot.tsx --
// that file is already a long motor-shaped state machine, and Domestic's
// questions (loss type, security warranty, specified items) have almost
// nothing in common with "who was driving" / "where was the other vehicle".
// Mirrors the same design choice as pulling Marine out into its own
// AnalystMarineClaimForm.tsx instead of bolting a fourth shape onto one file.

const RESPONSES = {
  GREETING: (name: string) => [
    `Hello ${name}! I'm your AI Claims Assistant for Domestic Package claims. What kind of loss are you reporting?`,
    `Hi ${name}! Let's get your home claim started. What type of loss happened?`,
    `Welcome, ${name}. I'll guide you through filing this claim. Which of these best describes what happened?`,
  ],
  ANALYZING_COVERAGE: [
    "Checking your policy sections and coverage eligibility...",
    "Cross-referencing this claim against your policy's selected sections...",
  ],
  FETCHING_POLICY: ["Retrieving your policy details from the secure vault..."],
  CREATING_CLAIM: ["Registering your claim and notifying our assessment team..."],
  ANALYZING_NARRATIVE: [
    "Let me make sure I've got the full picture...",
    "One moment, checking if I have enough detail for the assessor...",
  ],
  ASK_NARRATIVE_FOLLOWUP_INTRO: [
    "Thanks — just a couple of things I need before I can check your coverage: ",
    "Almost there, I just need a bit more detail: ",
  ],
  // Combined final step: estimated cost + photos together, instead of
  // separate questions.
  ASK_FINAL_STEP: [
    "Last step — what's your estimated claim value in KES, and please attach any photos of the damage.",
    "Almost done: give me a rough loss value in KES and upload any photos you have, then submit.",
  ],
  SUBMITTING: ["Uploading evidence and finalizing your submission..."],
};

// Bracketed hints for the one combined "describe what happened" question --
// covers everything the old per-field chain used to ask separately, so one
// detailed answer can address it all. Security-system wording only makes
// sense for a burglary claim, so it's added conditionally below.
function narrativeHint(lossType: string): string {
  const base =
    "mention the date and full address of the property, whether anyone was home at the time, " +
    "whether it was reported to the police, and whether anyone else witnessed or discovered it with you";
  if (lossType === "burglary") {
    return base + ", whether your alarm/security system was armed, and whether a specific high-value " +
      "item you've separately listed on your policy (e.g. a laptop, jewellery, a camera) was involved";
  }
  return base;
}

// Passed to assessNarrative()'s extra_fields -- domestic-specific facts
// beyond the fixed date/location/police/witnesses set every claim type
// already gets.
function extraFieldsFor(lossType: string): Record<string, string> {
  const fields: Record<string, string> = {
    home_occupied: "'Yes' or 'No' -- was anyone home at the time of the incident",
    has_specified_item: "'Yes' or 'No' -- does this involve a specific high-value item separately listed on the policy (e.g. a laptop, jewellery, a camera)",
    item_description: "description and serial number of the specified item, if any, or null",
  };
  if (lossType === "burglary") {
    fields.security_armed = "'Yes', 'No', or 'unknown' -- was the alarm/security system armed at the time";
  }
  return fields;
}

const LOSS_TYPES = [
  { key: "burglary", label: "Burglary / Theft" },
  { key: "fire", label: "Fire" },
  { key: "water", label: "Water Damage / Burst Pipe" },
  { key: "liability", label: "Liability / Other" },
];

type Message = { sender: "bot" | "user"; text?: string; component?: React.ReactNode };

// Burglary/theft claims often have nothing dramatic to photograph (a clean
// break-in leaves no visible damage) -- same reasoning ClaimChatbot.tsx uses
// for theft/fire motor claims having no vehicle to shoot.
const NO_PHOTO_NEEDED_PATTERN = /\b(stolen|theft|stole|burglar(y|ised|ized)?|broke in|break-?in)\b/i;
function narrativeSuggestsNoPhotosNeeded(narrative: string): boolean {
  return NO_PHOTO_NEEDED_PATTERN.test(narrative || "");
}

export default function DomesticClaimChatbot() {
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement>(null);

  const memberId = getSessionId("member") || "";
  const memberName = getSessionName("member") || "Member";

  const [messages, setMessages] = useState<Message[]>([]);
  const [step, setStep] = useState("START");
  const [inputValue, setInputValue] = useState("");
  const [isTyping, setIsTyping] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [inputValue]);

  const speech = useSpeechToText({
    onTranscript: (finalText) => {
      setInputValue((prev) => (prev.trim() ? `${prev.trim()} ${finalText}` : finalText));
    },
  });

  const formDataRef = useRef({
    member_id: memberId,
    claim_type: "domestic",
    loss_type: "",
    incident_date: "",
    incident_location: "",
    brief_description: "",
    coverage_check_id: "",
    policy_id: "",
    claim_id: "",
    narrative: "",
    estimated_cost: "",
    home_occupied: "",
    security_armed: "",
    police_reported: "",
    police_ob_number: "",
    has_specified_item: "",
    item_description: "",
    item_serial_number: "",
    witnesses_present: "",
    witness_details: "",
  });

  const [formData, setFormData] = useState(formDataRef.current);
  const [photos, setPhotos] = useState<File[]>([]);
  const [idDocument, setIdDocument] = useState<File | null>(null);
  const [finalCostInput, setFinalCostInput] = useState("");

  // The one combined "police / home occupied / security / specified item /
  // witnesses" step -- only facts the narrative extraction couldn't
  // confidently determine are shown, all in a single card.
  const [remainingDetails, setRemainingDetails] = useState<{
    police_reported: "Yes" | "No" | null;
    police_ob_number: string;
    home_occupied: "Yes" | "No" | null;
    security_armed: "Yes" | "No" | "unknown" | null;
    has_specified_item: "Yes" | "No" | null;
    item_description: string;
    witnesses_present: "Yes" | "No" | null;
    witness_details: string;
  }>({
    police_reported: null,
    police_ob_number: "",
    home_occupied: null,
    security_armed: null,
    has_specified_item: null,
    item_description: "",
    witnesses_present: null,
    witness_details: "",
  });

  const narrativeClarifyRoundRef = useRef(0);
  const narrativeGuessesRef = useRef<ExtractedIntakeFacts>({});

  const updateForm = (updates: Partial<typeof formDataRef.current>) => {
    const newData = { ...formDataRef.current, ...updates };
    formDataRef.current = newData;
    setFormData(newData);
  };

  const getRand = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)];

  const addBotMessage = async (text?: string, component?: React.ReactNode) => {
    setIsTyping(true);
    await new Promise((resolve) => setTimeout(resolve, 1000 + Math.random() * 1000));
    setIsTyping(false);

    if (!text) {
      setMessages((prev) => [...prev, { sender: "bot", component }]);
      return;
    }
    let currentText = "";
    setMessages((prev) => [...prev, { sender: "bot", text: "" }]);
    for (let i = 0; i < text.length; i++) {
      currentText += text[i];
      setMessages((prev) => {
        const updated = [...prev];
        updated[updated.length - 1] = { ...updated[updated.length - 1], text: currentText };
        return updated;
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    if (component) {
      setMessages((prev) => {
        const updated = [...prev];
        updated[updated.length - 1] = { ...updated[updated.length - 1], component };
        return updated;
      });
    }
  };

  const addUserMessage = (text: string, component?: React.ReactNode) => {
    setMessages((prev) => [...prev, { sender: "user", text, component }]);
  };

  useEffect(() => {
    ensureOllamaReady()
      .then((res) => {
        if (res.status !== "ready") console.info(`AI systems check: ${res.status}`, res.actions_taken);
      })
      .catch((err) => console.warn("AI systems readiness check failed", err));
  }, []);

  const startChat = async () => {
    const firstName = memberName.split(" ")[0];
    await addBotMessage(
      getRand(RESPONSES.GREETING(firstName)),
      <div className="flex flex-wrap gap-2 mt-3">
        {LOSS_TYPES.map((lt) => (
          <Button key={lt.key} className="rounded-full font-bold" variant="secondary" onClick={() => handleLossTypeSelect(lt.key, lt.label)}>
            {lt.label}
          </Button>
        ))}
      </div>
    );
    setStep("ASK_TYPE");
  };

  useEffect(() => {
    startChat();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isTyping, photos]);

  const handleLossTypeSelect = async (key: string, label: string) => {
    addUserMessage(label);
    updateForm({ loss_type: key });
    setStep("ASK_FULL_NARRATIVE");
    await addBotMessage(`Please describe the incident in detail — ${narrativeHint(key)}.`);
  };

  // --- MAX-3-QUESTIONS NARRATIVE INTAKE (mirrors ClaimChatbot.tsx / MarineClaimChatbot.tsx) ---

  const handleFullNarrativeSubmit = async (val: string) => {
    const combinedNarrative = formDataRef.current.narrative
      ? `${formDataRef.current.narrative}\n\n${val}`
      : val;
    updateForm({ narrative: combinedNarrative, brief_description: combinedNarrative.slice(0, 300) });

    await addBotMessage(getRand(RESPONSES.ANALYZING_NARRATIVE));
    let assessment: { sufficient: boolean; clarifying_question: string | null; extracted_facts?: ExtractedIntakeFacts };
    try {
      assessment = await assessNarrative({
        narrative: combinedNarrative,
        claim_type: "domestic",
        round: narrativeClarifyRoundRef.current,
        full_extraction: true,
        extra_fields: extraFieldsFor(formDataRef.current.loss_type),
      });
    } catch (err) {
      console.error("Narrative assessment failed, proceeding with what we have", err);
      assessment = { sufficient: true, clarifying_question: null, extracted_facts: {} };
    }
    narrativeGuessesRef.current = assessment.extracted_facts || {};
    applyExtractedCoreFacts();
    await resolveNarrativeFollowUp(assessment);
  };

  const handleNarrativeFollowupSubmit = async (val: string) => {
    const combinedNarrative = `${formDataRef.current.narrative}\n\n${val}`;
    updateForm({ narrative: combinedNarrative, brief_description: combinedNarrative.slice(0, 300) });
    await addBotMessage(getRand(RESPONSES.ANALYZING_NARRATIVE));
    try {
      const assessment = await assessNarrative({
        narrative: combinedNarrative,
        claim_type: "domestic",
        round: narrativeClarifyRoundRef.current,
        full_extraction: true,
        extra_fields: extraFieldsFor(formDataRef.current.loss_type),
      });
      narrativeGuessesRef.current = { ...narrativeGuessesRef.current, ...(assessment.extracted_facts || {}) };
      applyExtractedCoreFacts();
    } catch (err) {
      console.error("Follow-up narrative assessment failed, proceeding with what we have", err);
    }
    proceedToCoverageOrFallback();
  };

  const applyExtractedCoreFacts = () => {
    const f = narrativeGuessesRef.current as Record<string, unknown>;
    if (f.incident_date) updateForm({ incident_date: String(f.incident_date) });
    if (f.incident_location) updateForm({ incident_location: String(f.incident_location) });
  };

  const resolveNarrativeFollowUp = async (assessment: { sufficient: boolean; clarifying_question: string | null }) => {
    const missingCritical: string[] = [];
    if (!formDataRef.current.incident_date) missingCritical.push("the exact date it happened");
    if (!formDataRef.current.incident_location) missingCritical.push("the address of the property");

    const needsFollowUp = missingCritical.length > 0 || (!assessment.sufficient && !!assessment.clarifying_question);

    if (needsFollowUp && narrativeClarifyRoundRef.current < 1) {
      narrativeClarifyRoundRef.current += 1;
      const parts: string[] = [];
      if (missingCritical.length) parts.push(`could you tell me ${missingCritical.join(", ")}`);
      if (!assessment.sufficient && assessment.clarifying_question) parts.push(assessment.clarifying_question);
      setStep("ASK_NARRATIVE_FOLLOWUP");
      await addBotMessage(getRand(RESPONSES.ASK_NARRATIVE_FOLLOWUP_INTRO) + parts.join(". Also, "));
      return;
    }

    proceedToCoverageOrFallback();
  };

  const proceedToCoverageOrFallback = async () => {
    if (!formDataRef.current.incident_date || !formDataRef.current.incident_location) {
      setStep("ASK_LOCATION_DATE_FALLBACK");
      await addBotMessage("I still need the date and address to check your coverage — please give me both (e.g. \"12 March 2026, Kilimani, Nairobi\").");
      return;
    }
    setStep("PROCESSING");
    triggerCoverageCheck();
  };

  // Called once the claim is created -- decides whether the combined
  // police/home-occupied/security/specified-item/witnesses card is even
  // needed. Anything the narrative extraction already confidently answered
  // is applied directly; only genuinely unknown facts get shown.
  const proceedToRemainingDetails = () => {
    const f = narrativeGuessesRef.current as Record<string, unknown>;
    const isBurglary = formDataRef.current.loss_type === "burglary";
    const updates: Partial<typeof formDataRef.current> = {};

    const policeReported = (f.police_reported as string) || null;
    if (policeReported === "No") { updates.police_reported = "No"; updates.police_ob_number = "N/A"; }
    else if (policeReported === "Yes") { updates.police_reported = "Yes"; }

    const homeOccupied = (f.home_occupied as string) || null;
    if (homeOccupied === "Yes" || homeOccupied === "No") updates.home_occupied = homeOccupied;

    const securityArmed = isBurglary ? ((f.security_armed as string) || null) : "N/A";
    if (isBurglary && (securityArmed === "Yes" || securityArmed === "No" || securityArmed === "unknown")) {
      updates.security_armed = securityArmed;
    } else if (!isBurglary) {
      updates.security_armed = "N/A";
    }

    const hasSpecifiedItem = (f.has_specified_item as string) || null;
    if (hasSpecifiedItem === "No") { updates.has_specified_item = "No"; updates.item_description = "N/A"; updates.item_serial_number = "N/A"; }
    else if (hasSpecifiedItem === "Yes") {
      updates.has_specified_item = "Yes";
      if (f.item_description) updates.item_description = String(f.item_description);
    }

    const witnessesPresent = (f.witnesses_present as string) || null;
    if (witnessesPresent === "No") { updates.witnesses_present = "No"; updates.witness_details = "N/A"; }
    else if (witnessesPresent === "Yes") { updates.witnesses_present = "Yes"; }

    if (Object.keys(updates).length) updateForm(updates);

    const stillUnknown =
      updates.police_reported == null ||
      updates.home_occupied == null ||
      updates.has_specified_item == null ||
      updates.witnesses_present == null ||
      (isBurglary && updates.security_armed == null) ||
      (hasSpecifiedItem === "Yes" && !f.item_description);

    if (!stillUnknown) {
      proceedToFinalStep();
      return;
    }

    setRemainingDetails({
      police_reported: (updates.police_reported as "Yes" | "No") ?? null,
      police_ob_number: "",
      home_occupied: (updates.home_occupied as "Yes" | "No") ?? null,
      security_armed: isBurglary ? ((updates.security_armed as "Yes" | "No" | "unknown") ?? null) : "unknown",
      has_specified_item: (updates.has_specified_item as "Yes" | "No") ?? null,
      item_description: (updates.item_description as string) || "",
      witnesses_present: (updates.witnesses_present as "Yes" | "No") ?? null,
      witness_details: "",
    });
    setStep("ASK_REMAINING_DETAILS");
    addBotMessage("Just a few quick items before your estimated cost and photos:");
  };

  const submitRemainingDetails = () => {
    const r = remainingDetails;
    const isBurglary = formDataRef.current.loss_type === "burglary";
    if (
      r.police_reported == null || r.home_occupied == null || r.has_specified_item == null ||
      r.witnesses_present == null || (isBurglary && r.security_armed == null)
    ) return;
    addUserMessage("Here are the remaining details.");
    updateForm({
      police_reported: r.police_reported,
      police_ob_number: r.police_reported === "Yes" ? (r.police_ob_number || "Not provided") : "N/A",
      home_occupied: r.home_occupied,
      security_armed: isBurglary ? (r.security_armed || "unknown") : "N/A",
      has_specified_item: r.has_specified_item,
      item_description: r.has_specified_item === "Yes" ? (r.item_description || "Not specified") : "N/A",
      item_serial_number: r.has_specified_item === "Yes" ? (r.item_description || "Not specified") : "N/A",
      witnesses_present: r.witnesses_present,
      witness_details: r.witnesses_present === "Yes" ? (r.witness_details || "Not specified") : "N/A",
    });
    proceedToFinalStep();
  };

  const proceedToFinalStep = async () => {
    setStep("ASK_FINAL_STEP");
    await addBotMessage(getRand(RESPONSES.ASK_FINAL_STEP));
  };

  const handleSend = async () => {
    if (!inputValue) return;
    if (speech.listening) speech.stop();
    const val = inputValue;
    setInputValue("");
    addUserMessage(val);

    if (step === "ASK_FULL_NARRATIVE") {
      await handleFullNarrativeSubmit(val);
    } else if (step === "ASK_NARRATIVE_FOLLOWUP") {
      await handleNarrativeFollowupSubmit(val);
    } else if (step === "ASK_LOCATION_DATE_FALLBACK") {
      if (!formDataRef.current.incident_location) updateForm({ incident_location: val });
      if (!formDataRef.current.incident_date) updateForm({ incident_date: format(new Date(), "yyyy-MM-dd") });
      setStep("PROCESSING");
      triggerCoverageCheck();
    }
  };

  // --- API steps (mirrors ClaimChatbot.tsx's coverage/claim-creation flow) ---

  const triggerCoverageCheck = async () => {
    await addBotMessage(getRand(RESPONSES.ANALYZING_COVERAGE));
    const stillLoadingTimer = setTimeout(() => addBotMessage("Still loading..."), 15000);
    try {
      const result = await checkCoverage({
        member_id: formDataRef.current.member_id,
        claim_type: "domestic",
        incident_date: formDataRef.current.incident_date,
        incident_location: formDataRef.current.incident_location,
        brief_description: formDataRef.current.brief_description,
      });
      if (result.success && result.coverage_decision === "COVERED") {
        updateForm({ coverage_check_id: result.check_id });
        await addBotMessage(
          result.message,
          <div className="mt-3 space-y-4">
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 text-[11px] text-emerald-900">
              <div className="flex justify-between items-center mb-3">
                <Badge className="bg-emerald-600">COVERAGE CONFIRMED</Badge>
                <span className="font-mono opacity-60">{result.check_id}</span>
              </div>
              <div className="space-y-1 mb-4 italic">
                {result.reasons.map((r: string, i: number) => <p key={i}>• {r}</p>)}
              </div>
              <div className="grid grid-cols-2 gap-2 pt-3 border-t border-emerald-200">
                <div><p className="opacity-60 uppercase text-[9px] font-black">Policy</p><p className="font-bold">{result.policy_number}</p></div>
                <div><p className="opacity-60 uppercase text-[9px] font-black">Excess</p><p className="font-bold">KES {result.applicable_excess.toLocaleString()}</p></div>
              </div>
            </div>
            <Button className="w-full bg-primary font-bold py-6 shadow-lg shadow-primary/20" onClick={() => fetchPolicyAndConfirm(result.policy_number, result.check_id)}>
              Proceed to Claim Creation
            </Button>
          </div>
        );
      } else {
        await addBotMessage("Coverage Denied",
          <div className="mt-2 bg-destructive/5 border border-destructive/20 rounded-lg p-3 text-xs text-destructive">
            <p className="font-bold mb-2">{result.message}</p>
          </div>
        );
      }
    } catch (e) {
      await addBotMessage("The coverage server is unreachable.");
    } finally {
      clearTimeout(stillLoadingTimer);
    }
  };

  const fetchPolicyAndConfirm = async (policyNum: string, covId: string) => {
    addUserMessage("I want to proceed with the claim.");
    await addBotMessage(getRand(RESPONSES.FETCHING_POLICY));
    try {
      const res = await getMemberPolicies(memberId);
      const match = res.data.find((p: any) => p.policy_number === policyNum) || res.data[0];
      updateForm({ policy_id: match.policy_id });
      const current = formDataRef.current;
      await addBotMessage("Confirm registration details:",
        <div className="mt-3 space-y-4">
          <div className="bg-card border-2 border-primary/10 rounded-xl p-4 text-xs space-y-2">
            <p><strong>Incident Date:</strong> {current.incident_date}</p>
            <p><strong>Location:</strong> {current.incident_location}</p>
            <p className="italic opacity-70">"{current.brief_description}"</p>
          </div>
          <Button className="w-full h-12 bg-primary font-bold" onClick={() => executeCreateClaim(covId, match.policy_id)}>
            Confirm & Create Claim
          </Button>
        </div>
      );
    } catch (e) { await addBotMessage("Policy retrieval error."); }
  };

  const executeCreateClaim = async (covId: string, polId: string) => {
    addUserMessage("Confirm. Create the claim.");
    await addBotMessage(getRand(RESPONSES.CREATING_CLAIM));
    try {
      const current = formDataRef.current;
      const result = await createClaim({
        coverage_check_id: covId,
        member_id: current.member_id,
        policy_id: polId,
        incident_date: current.incident_date,
        incident_location: current.incident_location,
        brief_description: current.brief_description,
        claim_type: "domestic",
      });
      if (result.success) {
        updateForm({ claim_id: result.claim_id });
        const hasAssessor = !!result.assessor_assignment?.assigned && !!result.assessor_assignment?.assessor_name;
        await addBotMessage(
          result.message,
          <div className="mt-3 space-y-4">
            <div className="bg-primary text-primary-foreground rounded-xl p-4 shadow-xl">
              <div className="flex justify-between items-start mb-4">
                <div><p className="text-[9px] uppercase font-black opacity-60">Claim ID</p><p className="text-lg font-black">{result.claim_id}</p></div>
                <Badge variant="secondary" className="bg-white/20 text-white border-none">ACTIVE</Badge>
              </div>
              <div className="flex items-center gap-3 bg-white/10 p-3 rounded-lg">
                <Avatar className="size-8 bg-white/20 text-xs flex items-center justify-center font-bold">
                  {hasAssessor ? result.assessor_assignment.assessor_name[0] : "?"}
                </Avatar>
                <div>
                  <p className="text-[10px] opacity-70">Assigned Assessor</p>
                  <p className="text-xs font-bold">{hasAssessor ? result.assessor_assignment.assessor_name : "Pending assignment"}</p>
                </div>
              </div>
            </div>
            <Button className="w-full bg-primary py-6 font-bold" onClick={() => { addUserMessage("Moving to final step."); proceedToRemainingDetails(); }}>
              Continue
            </Button>
          </div>
        );
      } else {
        await addBotMessage("We couldn't register your claim just now. Please try again in a moment, or contact us if it keeps happening.");
      }
    } catch (e) { await addBotMessage("Claim registration failed."); }
  };

  const handleFinalSubmit = async (selectedPhotos: File[]) => {
    if (selectedPhotos.length === 0 && !narrativeSuggestsNoPhotosNeeded(formDataRef.current.narrative)) return;

    addUserMessage(
      selectedPhotos.length > 0 ? `Uploading ${selectedPhotos.length} photos and submitting report.` : "Submitting report -- no photos attached.",
      <div className="grid grid-cols-2 gap-2 mt-2">
        {selectedPhotos.map((f, i) => (
          <div key={i} className="text-[9px] bg-white/10 p-1 rounded border border-white/20 overflow-hidden text-ellipsis whitespace-nowrap">{f.name}</div>
        ))}
      </div>
    );

    setStep("FINALIZING");
    setPhotos([]);
    const finalIdDocument = idDocument;
    setIdDocument(null);
    await addBotMessage(getRand(RESPONSES.SUBMITTING));

    try {
      const current = formDataRef.current;
      const result = await submitMemberClaim({
        claim_id: current.claim_id,
        member_id: current.member_id,
        narrative: current.narrative,
        estimated_cost: Number(current.estimated_cost),
        location: current.incident_location,
        incident_date: current.incident_date,
        photos: selectedPhotos,
        police_reported: current.police_reported,
        police_ob_number: current.police_ob_number,
        witnesses_present: current.witnesses_present,
        witness_details: current.witness_details,
        id_document: finalIdDocument || undefined,
        // Feeds BR-SEC-006 (security warranty referral) and BR-SUB-003
        // (specified-item serial match) directly -- see business_rules.py.
        // Sending "" rather than "N/A" when there's no specified item
        // matters: BR-SUB-003 treats any non-empty item_serial_number as a
        // real claim to check against the policy's specified items, so
        // "N/A" was tripping a spurious mismatch finding on every claim
        // that answered "No" to "does this involve a specified item".
        structured_details: {
          loss_type: current.loss_type,
          home_occupied: current.home_occupied,
          alarm_armed: current.security_armed,
          ...(current.has_specified_item === "Yes"
            ? { item_serial_number: current.item_serial_number || current.item_description }
            : {}),
        },
      });

      if (result.success) {
        await addBotMessage(
          result.message,
          <div className="mt-4 space-y-4">
            <div className="bg-emerald-600 text-white rounded-2xl p-5 shadow-2xl">
              <p className="text-[10px] uppercase font-black opacity-70">Reference Number</p>
              <h3 className="text-2xl font-black mb-6">{result.reference_number}</h3>
            </div>
            <Button variant="outline" className="w-full py-6 font-bold" onClick={() => navigate("/member/dashboard")}>
              Return to Dashboard
            </Button>
          </div>
        );
        setStep("FINISHED");
      }
    } catch (e) { await addBotMessage("Submission error."); }
  };

  return (
    <MemberLayout>
      <div className="flex flex-col h-[calc(100vh-64px)] bg-background">
        <div className="px-6 py-3 border-b bg-card flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className={`size-2 rounded-full animate-pulse ${step === "FINISHED" ? "bg-emerald-500" : "bg-primary"}`}></div>
            <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Domestic Package Claim -- Xenova Agentic AI</span>
          </div>
        </div>

        <ScrollArea className="flex-1 p-4 md:p-8">
          <div className="max-w-2xl mx-auto space-y-6">
            {messages.map((m, i) => (
              <div key={i} className={`flex ${m.sender === "bot" ? "justify-start" : "justify-end"} gap-3`}>
                {m.sender === "bot" && (
                  <Avatar className="size-8 bg-primary text-primary-foreground flex items-center justify-center">
                    <span className="material-symbols-outlined text-sm">psychology</span>
                  </Avatar>
                )}
                <div className={`max-w-[85%] rounded-2xl px-5 py-3 shadow-sm ${m.sender === "bot" ? "bg-card text-foreground border border-primary/10" : "bg-primary text-primary-foreground shadow-primary/20"}`}>
                  {m.text && <p className="text-sm leading-relaxed whitespace-pre-wrap">{m.text}</p>}
                  {m.component}
                </div>
              </div>
            ))}

            {step === "ASK_REMAINING_DETAILS" && (
              <div className="flex justify-start gap-3">
                <Avatar className="size-8 bg-primary text-primary-foreground flex items-center justify-center"><span className="material-symbols-outlined text-sm">psychology</span></Avatar>
                <div className="bg-card border rounded-2xl p-5 w-full max-w-[85%] shadow-lg space-y-4">
                  {remainingDetails.police_reported == null && (
                    <div>
                      <p className="text-xs font-bold mb-1.5">Was this reported to the police?</p>
                      <div className="flex gap-2">
                        <Button size="sm" variant={remainingDetails.police_reported === "Yes" ? "default" : "outline"} className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, police_reported: "Yes" }))}>Yes</Button>
                        <Button size="sm" variant="outline" className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, police_reported: "No" }))}>No</Button>
                      </div>
                    </div>
                  )}
                  {remainingDetails.police_reported === "Yes" && (
                    <div>
                      <label className="text-[10px] text-muted-foreground mb-1 block">Police OB/Abstract number (if you have it)</label>
                      <Input value={remainingDetails.police_ob_number} onChange={(e) => setRemainingDetails((r) => ({ ...r, police_ob_number: e.target.value }))} />
                    </div>
                  )}

                  {remainingDetails.home_occupied == null && (
                    <div>
                      <p className="text-xs font-bold mb-1.5">Was anyone home at the time?</p>
                      <div className="flex gap-2">
                        <Button size="sm" variant={remainingDetails.home_occupied === "Yes" ? "default" : "outline"} className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, home_occupied: "Yes" }))}>Yes</Button>
                        <Button size="sm" variant="outline" className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, home_occupied: "No" }))}>No</Button>
                      </div>
                    </div>
                  )}

                  {formDataRef.current.loss_type === "burglary" && remainingDetails.security_armed == null && (
                    <div>
                      <p className="text-xs font-bold mb-1.5">Was your alarm/security system armed at the time?</p>
                      <div className="flex gap-2">
                        <Button size="sm" variant={remainingDetails.security_armed === "Yes" ? "default" : "outline"} className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, security_armed: "Yes" }))}>Yes</Button>
                        <Button size="sm" variant="outline" className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, security_armed: "No" }))}>No</Button>
                        <Button size="sm" variant="outline" className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, security_armed: "unknown" }))}>Not sure</Button>
                      </div>
                    </div>
                  )}

                  {remainingDetails.has_specified_item == null && (
                    <div>
                      <p className="text-xs font-bold mb-1.5">Does this involve a specific high-value item you've separately listed on your policy?</p>
                      <div className="flex gap-2">
                        <Button size="sm" variant={remainingDetails.has_specified_item === "Yes" ? "default" : "outline"} className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, has_specified_item: "Yes" }))}>Yes</Button>
                        <Button size="sm" variant="outline" className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, has_specified_item: "No" }))}>No</Button>
                      </div>
                    </div>
                  )}
                  {remainingDetails.has_specified_item === "Yes" && !remainingDetails.item_description && (
                    <div>
                      <label className="text-[10px] text-muted-foreground mb-1 block">Describe the item and its serial number, if you have it</label>
                      <Input value={remainingDetails.item_description} onChange={(e) => setRemainingDetails((r) => ({ ...r, item_description: e.target.value }))} />
                    </div>
                  )}

                  {remainingDetails.witnesses_present == null && (
                    <div>
                      <p className="text-xs font-bold mb-1.5">Did anyone else witness or discover this with you?</p>
                      <div className="flex gap-2">
                        <Button size="sm" variant={remainingDetails.witnesses_present === "Yes" ? "default" : "outline"} className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, witnesses_present: "Yes" }))}>Yes</Button>
                        <Button size="sm" variant="outline" className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, witnesses_present: "No" }))}>No</Button>
                      </div>
                    </div>
                  )}
                  {remainingDetails.witnesses_present === "Yes" && (
                    <div>
                      <label className="text-[10px] text-muted-foreground mb-1 block">Witness name/phone (if available)</label>
                      <Input value={remainingDetails.witness_details} onChange={(e) => setRemainingDetails((r) => ({ ...r, witness_details: e.target.value }))} />
                    </div>
                  )}

                  <Button
                    className="w-full bg-primary font-bold py-6"
                    disabled={
                      remainingDetails.police_reported == null || remainingDetails.home_occupied == null ||
                      remainingDetails.has_specified_item == null || remainingDetails.witnesses_present == null ||
                      (formDataRef.current.loss_type === "burglary" && remainingDetails.security_armed == null)
                    }
                    onClick={submitRemainingDetails}
                  >
                    Continue
                  </Button>
                </div>
              </div>
            )}

            {step === "ASK_FINAL_STEP" && (
              <div className="flex justify-start gap-3">
                <Avatar className="size-8 bg-primary text-primary-foreground flex items-center justify-center"><span className="material-symbols-outlined text-sm">psychology</span></Avatar>
                <div className="bg-card border rounded-2xl p-5 w-full max-w-[85%] shadow-lg">
                  <label className="text-[10px] text-muted-foreground mb-1 block">Estimated claim value (KES)</label>
                  <Input
                    type="number"
                    className="mb-4"
                    placeholder="e.g. 150000"
                    value={finalCostInput}
                    onChange={(e) => setFinalCostInput(e.target.value)}
                  />

                  <label className="text-[10px] text-muted-foreground mb-1 block">
                    Photos {narrativeSuggestsNoPhotosNeeded(formDataRef.current.narrative) ? "(optional -- a clean break-in may leave nothing to photograph)" : ""}
                  </label>
                  <Input
                    type="file"
                    multiple
                    accept="image/*"
                    className="mb-4"
                    onChange={(e) => {
                      const newFiles = Array.from(e.target.files || []);
                      setPhotos((prev) => {
                        const existingKeys = new Set(prev.map((f) => `${f.name}:${f.size}`));
                        const toAdd = newFiles.filter((f) => !existingKeys.has(`${f.name}:${f.size}`));
                        return [...prev, ...toAdd];
                      });
                      e.target.value = "";
                    }}
                  />
                  {photos.length > 0 && (
                    <div className="grid grid-cols-4 gap-2 mb-4">
                      {photos.map((f, i) => (
                        <div key={`${f.name}-${f.size}-${i}`} className="relative aspect-square bg-muted rounded border text-[8px] p-1 flex items-center justify-center text-center overflow-hidden">
                          {f.name}
                          <button type="button" onClick={() => setPhotos((prev) => prev.filter((_, pi) => pi !== i))} className="absolute -top-1.5 -right-1.5 size-4 rounded-full bg-destructive text-white flex items-center justify-center text-[9px] leading-none" title="Remove this photo">
                            <span className="material-symbols-outlined text-[11px]">close</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="border-t pt-4 mt-2 mb-2 space-y-3">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Supporting Documents (optional)</p>
                    <div>
                      <label className="text-[10px] text-muted-foreground mb-1 block">National ID photo</label>
                      <Input type="file" accept="image/*" className="text-xs" onChange={(e) => setIdDocument(e.target.files?.[0] || null)} />
                      {idDocument && <p className="text-[10px] text-emerald-600 mt-1">{idDocument.name}</p>}
                    </div>
                  </div>
                  <Button
                    className="w-full bg-primary font-bold py-6"
                    disabled={(photos.length === 0 && !narrativeSuggestsNoPhotosNeeded(formDataRef.current.narrative)) || isTyping || !finalCostInput}
                    onClick={() => { updateForm({ estimated_cost: finalCostInput }); handleFinalSubmit(photos); }}
                  >
                    Submit Claim
                  </Button>
                </div>
              </div>
            )}

            {isTyping && <div className="p-2 bg-muted w-12 rounded-full text-center text-xs animate-pulse ml-11">...</div>}
            <div ref={scrollRef} />
          </div>
        </ScrollArea>

        <div className="p-4 border-t bg-card">
          <div className="max-w-2xl mx-auto">
            {speech.listening && (
              <p className="text-xs text-primary font-medium mb-1.5 flex items-center gap-1.5 animate-pulse">
                <span className="material-symbols-outlined text-[14px]">graphic_eq</span>
                Recording... tap the mic again when you're done
              </p>
            )}
            {speech.transcribing && (
              <p className="text-xs text-muted-foreground font-medium mb-1.5 flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[14px] animate-spin">progress_activity</span>
                Transcribing...
              </p>
            )}
            {speech.error && !speech.listening && !speech.transcribing && (
              <p className="text-xs text-destructive font-medium mb-1.5">{speech.error}</p>
            )}
            <div className="flex gap-3 items-end">
              {(() => {
                const inputDisabled = ["ASK_TYPE", "ASK_REMAINING_DETAILS", "ASK_FINAL_STEP", "FINISHED", "PROCESSING", "FINALIZING"].includes(step);
                return (
                  <>
                    <Textarea
                      ref={inputRef}
                      className="flex-1 min-h-12 max-h-40 resize-none py-3 overflow-y-auto"
                      rows={1}
                      placeholder="Type or tap the mic to talk..."
                      value={inputValue}
                      onChange={(e) => setInputValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          handleSend();
                        }
                      }}
                      disabled={inputDisabled}
                    />
                    {speech.supported && (
                      <Button
                        type="button"
                        variant={speech.listening ? "default" : "outline"}
                        className={`size-12 rounded-full shrink-0 ${speech.listening ? "bg-destructive hover:bg-destructive/90 text-destructive-foreground" : ""}`}
                        onClick={() => (speech.listening ? speech.stop() : speech.start())}
                        disabled={inputDisabled || speech.transcribing}
                        title={speech.listening ? "Stop recording" : "Speak your answer"}
                      >
                        <span className="material-symbols-outlined">{speech.listening ? "stop" : "mic"}</span>
                      </Button>
                    )}
                    <Button className="size-12 rounded-full shrink-0" onClick={handleSend} disabled={!inputValue}>
                      <span className="material-symbols-outlined">send</span>
                    </Button>
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      </div>
    </MemberLayout>
  );
}
