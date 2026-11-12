import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import MemberLayout from "@/layouts/MemberLayout";
import AnalystLayout from "@/layouts/AnalystLayout";
import { checkCoverage, getMemberPolicies, createClaim, submitMemberClaim, assessNarrative, ensureOllamaReady, searchMembers, ExtractedIntakeFacts, MemberSearchResult } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { format } from "date-fns";
import { useSpeechToText } from "@/hooks/useSpeechToText";
import { findSimilarRoads } from "@/lib/kenyaRoads";
import { getSessionId, getSessionName } from "@/lib/session";

// --- DYNAMIC RESPONSE VARIATIONS ---
const RESPONSES = {
  GREETING: (name: string) => [
    `Hello ${name}! I'm your AI Claims Assistant. Let's start with your coverage verification. What type of claim is this?`,
    `Hi ${name}! I'm here to help you file your claim quickly. To get started, what's the nature of the incident?`,
    `Greetings, ${name}. I'll guide you through the claims process step-by-step. Which category does this claim fall under?`,
    `Welcome, ${name}. I'm Xenova AI. Let's look into your policy. What type of claim are we initiating today?`,
    `Hey ${name}! Ready to assist with your claim. First, please select the claim type below:`
  ],
  // Analyst-mode phrasing: the person typing is the analyst on the phone
  // with the member, not the member themselves -- "Welcome, Brian" reads as
  // if the bot thinks it's talking to Brian directly, which it isn't.
  ANALYST_GREETING: (name: string) => [
    `Let's get ${name}'s claim started. I'll guide you through coverage verification first. What type of claim is this?`,
    `Filing for ${name}. To get started, what's the nature of the incident they've described?`,
    `I'll walk you through ${name}'s claim step-by-step. Which category does this fall under?`,
    `Let's look into ${name}'s policy. What type of claim are we initiating today?`,
    `Ready to log ${name}'s claim. First, please select the claim type below:`
  ],
  // The single, combined "describe what happened" question that replaces the
  // old separate date/driver/location/brief-description/narrative steps --
  // the bracketed hints tell the claimant everything the removed questions
  // used to ask, so one detailed answer can cover all of it. Whatever this
  // doesn't clearly cover gets asked as a single, targeted live follow-up
  // (see ASK_NARRATIVE_FOLLOWUP) instead of a fixed sequence of questions.
  ASK_FULL_NARRATIVE: [
    "Let's get started. Please describe the incident in detail — mention the date it happened, where it happened, who was driving, and whether it was reported to police or if there were any witnesses or injuries.",
    "To file this claim, describe what happened in as much detail as you can — include the date, the location, who was driving, and whether police were involved or anyone witnessed it or got hurt.",
    "Tell me the full story of what happened: when, where, who was driving, and whether police, witnesses, or injuries were involved.",
  ],
  ASK_NARRATIVE_FOLLOWUP_INTRO: [
    "Thanks — just a couple of things I need before I can check your coverage: ",
    "Almost there, I just need a bit more detail: ",
  ],
  ANALYZING_COVERAGE: [
    "Analyzing your policy rules and verifying driver authority...",
    "Checking your policy limits and coverage eligibility...",
    "Validating incident data against your active policy...",
    "Running a real-time coverage verification. One moment...",
    "Cross-referencing your claim details with our underwriting rules..."
  ],
  FETCHING_POLICY: [
    "Syncing policy IDs for claim registration...",
    "Retrieving your policy details from the secure vault...",
    "Connecting to the policy management system...",
    "Fetching your specific policy parameters for this claim...",
    "Accessing your insurance records to finalize the setup..."
  ],
  CREATING_CLAIM: [
    "Registering claim and assigning field assessor...",
    "Creating your official claim record in the system...",
    "Finalizing claim registration and notifying our assessment team...",
    "Generating your unique claim ID and dispatching an assessor...",
    "Submitting your details to the claims department. Please wait..."
  ],
  ANALYZING_NARRATIVE: [
    "Let me make sure I've got the full picture...",
    "Reviewing what you've told me so far...",
    "One moment, checking if I have enough detail for the assessor...",
    "Just double-checking your account for completeness...",
  ],
  ASK_THIRD_PARTY: [
    "Was another vehicle, pedestrian, or object involved in this incident?",
    "Was there a third party involved — another car, a pedestrian, or something you collided with?",
  ],
  ASK_THIRD_PARTY_DETAILS: [
    "Please provide the other vehicle's registration number and type/model if you know it (or write 'unknown').",
    "What details do you have on the other party — registration plate, vehicle type? Write 'unknown' if you don't have this.",
  ],
  ASK_THIRD_PARTY_FLED: [
    "Did the other party leave the scene before you could exchange details?",
    "Was the other driver still there when you exchanged information, or did they leave?",
  ],
  ASK_OTHER_VEHICLE_POSITION: [
    "Where was the other vehicle in relation to yours at the moment of impact?",
    "To help us accurately reconstruct the accident, where was the other vehicle positioned when it hit you?",
  ],
  ASK_POLICE: [
    "Was this incident reported to the police?",
    "Did you file a report with the police about this incident?",
  ],
  ASK_OB_NUMBER: [
    "Please provide the police OB/Abstract number.",
    "What's the OB (Occurrence Book) or Abstract number from the police report?",
  ],
  ASK_WITNESSES: [
    "Were there any witnesses to the incident?",
    "Did anyone else see what happened?",
  ],
  ASK_WITNESS_DETAILS: [
    "Please provide the witness's name and phone number if available.",
    "What contact details do you have for the witness?",
  ],
  ASK_INJURIES: [
    "Was anyone injured in the incident?",
    "Did the incident result in any injuries to you, your passengers, or anyone else?",
  ],
  ASK_INJURY_DETAILS: [
    "Please briefly describe the injuries.",
    "Could you give a short description of the injuries sustained?",
  ],
  // Last combined step: estimated cost + photos together in one card,
  // instead of two separate questions.
  ASK_FINAL_STEP: [
    "Last step — what's your estimated cost in KES, and please attach any photos of the damage.",
    "Almost done: give me a rough cost estimate in KES and upload any damage photos you have, then submit.",
    "Final step. Enter your estimated cost in KES and attach photos of the damage to wrap this up.",
  ],
  SUBMITTING: [
    "Uploading evidence and analyzing submission...",
    "Transmitting your claim file to the headquarters...",
    "Finalizing your submission and archiving the evidence...",
    "Syncing your photos and narrative with the claim record...",
    "Processing your final claim report. This won't take long..."
  ]
};

type Message = {
  sender: "bot" | "user";
  text?: string;
  component?: React.ReactNode;
};

// Theft/fire claims have no vehicle left to photograph (or nothing usefully
// photographable), unlike a collision -- forcing a damage photo before
// "Submit Claim" unlocks on those blocks a legitimate claimant with nothing
// to attach. Keyword-based, same style as the backend's own narrative
// keyword fallbacks (pipeline_bridge.py) -- a simple, explainable heuristic
// rather than another LLM round-trip just to decide whether a photo picker
// should be required.
const NO_PHOTO_NEEDED_PATTERN = /\b(stolen|theft|stole|carjack(ed)?|hijack(ed)?|burnt|burned|burnt out|gutted by fire|caught fire|engulfed in flames)\b/i;
function narrativeSuggestsNoPhotosNeeded(narrative: string): boolean {
  return NO_PHOTO_NEEDED_PATTERN.test(narrative || "");
}

export default function ClaimChatbot({ analystMode = false }: { analystMode?: boolean }) {
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement>(null);

  const selfMemberId = getSessionId("member") || "";
  const selfMemberName = getSessionName("member") || "Member";

  // In analyst mode there's no logged-in member -- the caller's identity is
  // resolved via search partway through the conversation instead of coming
  // from this session's own login.
  const [resolvedMember, setResolvedMember] = useState<{ id: string; name: string } | null>(
    analystMode ? null : { id: selfMemberId, name: selfMemberName }
  );
  const memberId = resolvedMember?.id || "";
  const memberName = resolvedMember?.name || "Member";

  const [memberQuery, setMemberQuery] = useState("");
  const [memberResults, setMemberResults] = useState<MemberSearchResult[]>([]);
  const [searchingMembers, setSearchingMembers] = useState(false);

  const [messages, setMessages] = useState<Message[]>([]);
  const [step, setStep] = useState("START");
  const [inputValue, setInputValue] = useState("");
  const [isTyping, setIsTyping] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Auto-grow the input box to fit whatever's typed (up to a cap) --
  // re-runs on every inputValue change, including when it's cleared
  // programmatically (after send, or a suggestion-chip click), not just
  // on user keystrokes, so the box always snaps back to one line then too.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [inputValue]);

  // Lets the claimant talk instead of type for any free-text question --
  // narrative, driver name, location, witness/injury details, all funnel
  // through the same input bar, so one mic button here covers every step.
  const speech = useSpeechToText({
    onTranscript: (finalText) => {
      setInputValue((prev) => (prev.trim() ? `${prev.trim()} ${finalText}` : finalText));
    },
  });

  // const [formData, setFormData] = useState({
  //   member_id: memberId,
  //   claim_type: "",
  //   incident_date: "",
  //   incident_location: "",
  //   driver_name: "",
  //   brief_description: "",
  //   coverage_check_id: "", 
  //   policy_id: "",
  //   claim_id: "", 
  //   narrative: "", 
  //   estimated_cost: "", 
  // });

  // 1. ADD THIS REF to track the latest data without closure issues
  const formDataRef = useRef({
    member_id: memberId,
    claim_type: "",
    incident_date: "",
    incident_location: "",
    driver_name: "",
    brief_description: "",
    coverage_check_id: "", 
    policy_id: "",
    claim_id: "",
    narrative: "",
    estimated_cost: "",
    third_party_involved: "",
    third_party_details: "",
    third_party_fled: "",
    other_vehicle_position: "",
    police_reported: "",
    police_ob_number: "",
    witnesses_present: "",
    witness_details: "",
    injuries_reported: "",
    injury_details: "",
  });

  const [formData, setFormData] = useState(formDataRef.current);
  const [photos, setPhotos] = useState<File[]>([]);
  const [idDocument, setIdDocument] = useState<File | null>(null);

  // The one combined "third party / police / witnesses / injuries" step --
  // only the facts the narrative extraction couldn't confidently determine
  // are actually shown to the claimant, all in a single card instead of a
  // sequence of separate questions.
  const [remainingDetails, setRemainingDetails] = useState<{
    third_party_involved: "Yes" | "No" | null;
    third_party_details: string;
    police_reported: "Yes" | "No" | null;
    police_ob_number: string;
    witnesses_present: "Yes" | "No" | null;
    witness_details: string;
    injuries_reported: "Yes" | "No" | null;
    injury_details: string;
  }>({
    third_party_involved: null,
    third_party_details: "",
    police_reported: null,
    police_ob_number: "",
    witnesses_present: null,
    witness_details: "",
    injuries_reported: null,
    injury_details: "",
  });

  // Final combined step's cost estimate -- entered inline on the same card
  // as the photo picker, instead of as its own separate question.
  const [finalCostInput, setFinalCostInput] = useState("");

  // Agentic narrative intake: how many clarifying follow-ups we've asked
  // this claim, so the loop can't run forever if the claimant keeps
  // giving vague answers. Capped at 1 round for the combined-narrative flow
  // -- one live follow-up message is the whole point, not another sequence.
  const narrativeClarifyRoundRef = useRef(0);

  // Facts the narrative-sufficiency check already found explicit answers
  // for (third party, police, witnesses, injuries) -- lets the structured
  // follow-up questions confirm what was already said instead of asking
  // blind, which reads as not having listened to a detailed narrative.
  const narrativeGuessesRef = useRef<ExtractedIntakeFacts>({});

  // 2. Helper to update both state (for UI) and Ref (for API calls)
  const updateForm = (updates: Partial<typeof formDataRef.current>) => {
    const newData = { ...formDataRef.current, ...updates };
    formDataRef.current = newData;
    setFormData(newData);
  };

  // Helper to pick a random variation
  const getRand = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)];

  // --- STREAMING ENGINE ---
  const addBotMessage = async (text?: string, component?: React.ReactNode) => {
    setIsTyping(true);
    
    // Simulate thinking time (random between 1s and 2s)
    await new Promise(resolve => setTimeout(resolve, 1000 + Math.random() * 1000));
    
    setIsTyping(false);

    if (!text) {
      setMessages((prev) => [...prev, { sender: "bot", component }]);
      return;
    }

    // Initialize streaming message
    let currentText = "";
    setMessages((prev) => [...prev, { sender: "bot", text: "" }]);

    // Stream text character by character
    for (let i = 0; i < text.length; i++) {
      currentText += text[i];
      setMessages((prev) => {
        const updated = [...prev];
        updated[updated.length - 1] = { ...updated[updated.length - 1], text: currentText };
        return updated;
      });
      await new Promise(resolve => setTimeout(resolve, 15)); // Typing speed
    }

    // If there is a component, add it after text streaming finishes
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

  // As soon as a member starts filing a claim, make sure the self-hosted AI
  // stack (Ollama, reached over the SSH tunnel to the devserver) is actually
  // up -- fire-and-forget, since the tunnel/container occasionally die
  // silently between claims and everything downstream (coverage check,
  // narrative analysis, physics) depends on it. Never blocks the greeting;
  // if recovery is needed it happens in the background while the claimant
  // is still answering the first couple of questions.
  useEffect(() => {
    ensureOllamaReady()
      .then((res) => {
        if (res.status !== "ready") {
          console.info(`AI systems check: ${res.status}`, res.actions_taken);
        }
      })
      .catch((err) => console.warn("AI systems readiness check failed", err));
  }, []);

  // 1. Initial Greeting -- in analyst mode this only runs once a caller has
  // been identified via search (see startMemberSearch/handleMemberSelected
  // below); a name override avoids reading a stale `memberName` closure
  // from before the just-selected member's state update lands.
  const startChat = async (firstNameOverride?: string) => {
    const firstName = (firstNameOverride || memberName).split(" ")[0];
    await addBotMessage(getRand(analystMode ? RESPONSES.ANALYST_GREETING(firstName) : RESPONSES.GREETING(firstName)),
      <div className="flex flex-wrap gap-2 mt-3">
        {["Motor", "Domestic", "Marine"].map(type => (
          <Button key={type} className="rounded-full font-bold" variant="secondary" onClick={() => handleClaimTypeSelect(type)}>
            {type}
          </Button>
        ))}
      </div>
    );
    setStep("ASK_TYPE");
  };

  const runMemberSearch = async (query: string) => {
    setMemberQuery(query);
    if (query.trim().length < 2) {
      setMemberResults([]);
      return;
    }
    setSearchingMembers(true);
    try {
      const res = await searchMembers(query.trim());
      setMemberResults(res.results || []);
    } catch (err) {
      console.error("Member search failed", err);
    } finally {
      setSearchingMembers(false);
    }
  };

  const handleMemberSelected = async (m: MemberSearchResult) => {
    setResolvedMember({ id: m.member_id, name: m.name });
    updateForm({ member_id: m.member_id });
    setMemberResults([]);
    setMemberQuery("");
    addUserMessage(`Filing for ${m.name} (${m.member_id})`);
    startChat(m.name);
  };

  const startMemberSearch = async () => {
    setStep("MEMBER_SEARCH");
    await addBotMessage("Who are you filing this claim for? Search by the caller's name, phone number, or member ID.");
  };

  useEffect(() => {
    if (analystMode) {
      startMemberSearch();
    } else {
      startChat();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isTyping, photos]);

  // --- LOGIC HANDLERS ---

  const handleClaimTypeSelect = async (type: string) => {
    // Domestic Package claims (burglary, fire, water damage etc.) don't map
    // onto this flow's driver/other-vehicle questions at all -- hand off to
    // the dedicated Domestic conversational intake instead of continuing a
    // Motor-shaped conversation. Only for member self-service: an analyst on
    // the phone with a caller stays in this flow (no separate Domestic
    // analyst form exists yet, unlike Marine's AnalystMarineClaimForm).
    if (type === "Domestic" && !analystMode) {
      addUserMessage(type);
      navigate("/member/file-domestic-claim");
      return;
    }
    // Marine (Hull/Cargo/Goods-in-Transit) has its own dedicated
    // conversational intake (MarineClaimChatbot.tsx) for the same reason
    // Domestic does -- its questions (vessel speed/heading, shipment
    // quantities, transporter details) have nothing to do with this flow's
    // driver/other-vehicle questions. Without this redirect, selecting
    // "Marine" here silently fell through into the Motor-shaped flow below
    // and asked vehicle-operator questions that make no sense for a cargo
    // or vessel loss. Member self-service only -- an analyst on the phone
    // still has AnalystMarineClaimForm.tsx for the same claim types.
    if (type === "Marine" && !analystMode) {
      addUserMessage(type);
      navigate("/member/file-marine-claim");
      return;
    }
    addUserMessage(type);
    updateForm({ claim_type: type.toLowerCase() }); // Use helper
    setStep("ASK_FULL_NARRATIVE");
    await addBotMessage(getRand(RESPONSES.ASK_FULL_NARRATIVE));
  };

  // --- MAX-3-QUESTIONS NARRATIVE INTAKE ---
  // The claimant's very first answer (ASK_FULL_NARRATIVE) is one combined
  // "describe what happened" question with bracketed hints covering
  // everything the old separate date/driver/location/third-party/police/
  // witness/injury questions used to ask individually. This extracts as much
  // as it can from that single answer, asks ONE live follow-up only for
  // whatever's still missing, then moves straight to coverage check and
  // claim creation -- no fixed sequence of questions after that.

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
        claim_type: formDataRef.current.claim_type,
        round: narrativeClarifyRoundRef.current,
        full_extraction: true,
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
        claim_type: formDataRef.current.claim_type,
        round: narrativeClarifyRoundRef.current,
        full_extraction: true,
      });
      narrativeGuessesRef.current = { ...narrativeGuessesRef.current, ...(assessment.extracted_facts || {}) };
      applyExtractedCoreFacts();
    } catch (err) {
      console.error("Follow-up narrative assessment failed, proceeding with what we have", err);
    }
    proceedToCoverageOrFallback();
  };

  // Pulls incident_date/incident_location/driver_name straight into the form
  // the moment the extraction finds them -- these are hard-required inputs
  // to checkCoverage(), so they need to land on formDataRef regardless of
  // which round they were found in.
  const applyExtractedCoreFacts = () => {
    const f = narrativeGuessesRef.current;
    const updates: Partial<typeof formDataRef.current> = {};
    if (f.incident_date) updates.incident_date = f.incident_date;
    if (f.incident_location) updates.incident_location = f.incident_location;
    if (f.driver_name) updates.driver_name = f.driver_name;
    if (f.estimated_cost != null) updates.estimated_cost = String(f.estimated_cost);
    if (Object.keys(updates).length) updateForm(updates);
  };

  const resolveNarrativeFollowUp = async (assessment: { sufficient: boolean; clarifying_question: string | null }) => {
    const missingCritical: string[] = [];
    if (!formDataRef.current.incident_date) missingCritical.push("the exact date it happened");
    if (!formDataRef.current.incident_location) missingCritical.push("where it happened");
    if (!formDataRef.current.driver_name) missingCritical.push("who was driving");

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

  // Capped at one clarification round -- if the claimant still hasn't given
  // a date/location after that, fall back to asking those two directly
  // rather than looping forever, since checkCoverage hard-requires them.
  const proceedToCoverageOrFallback = async () => {
    if (!formDataRef.current.incident_date || !formDataRef.current.incident_location) {
      setStep("ASK_LOCATION_DATE_FALLBACK");
      await addBotMessage("I still need the date and location to check your coverage — please give me both (e.g. \"12 March 2026, Mombasa Road\").");
      return;
    }
    if (!formDataRef.current.driver_name) updateForm({ driver_name: memberName });
    setStep("PROCESSING");
    triggerCoverageCheck();
  };

  // Called once the claim is created -- decides whether the combined
  // third-party/police/witness/injury card is even needed. Anything the
  // narrative extraction already confidently answered is applied directly;
  // only genuinely unknown facts get shown, all in one card.
  const proceedToRemainingDetails = () => {
    const facts = narrativeGuessesRef.current;
    const updates: Partial<typeof formDataRef.current> = {};
    if (facts.third_party_involved === "No") {
      updates.third_party_involved = "No"; updates.third_party_details = "N/A";
      updates.third_party_fled = "N/A"; updates.other_vehicle_position = "N/A";
    } else if (facts.third_party_involved === "Yes") {
      updates.third_party_involved = "Yes";
      updates.third_party_fled = "Unknown"; updates.other_vehicle_position = "Not specified";
      if (facts.third_party_summary) updates.third_party_details = facts.third_party_summary;
    }
    if (facts.police_reported === "No") { updates.police_reported = "No"; updates.police_ob_number = "N/A"; }
    else if (facts.police_reported === "Yes") { updates.police_reported = "Yes"; }
    if (facts.witnesses_present === "No") { updates.witnesses_present = "No"; updates.witness_details = "N/A"; }
    else if (facts.witnesses_present === "Yes") { updates.witnesses_present = "Yes"; }
    if (facts.injuries_reported === "No") { updates.injuries_reported = "No"; updates.injury_details = "N/A"; }
    else if (facts.injuries_reported === "Yes") { updates.injuries_reported = "Yes"; }
    if (Object.keys(updates).length) updateForm(updates);

    const needsThirdPartyDetails = facts.third_party_involved === "Yes" && !facts.third_party_summary;
    const stillUnknown =
      facts.third_party_involved == null || facts.police_reported == null ||
      facts.witnesses_present == null || facts.injuries_reported == null ||
      needsThirdPartyDetails || facts.police_reported === "Yes" ||
      facts.witnesses_present === "Yes" || facts.injuries_reported === "Yes";

    if (!stillUnknown) {
      proceedToFinalStep();
      return;
    }

    setRemainingDetails({
      third_party_involved: facts.third_party_involved ?? null,
      third_party_details: facts.third_party_summary || "",
      police_reported: facts.police_reported ?? null,
      police_ob_number: "",
      witnesses_present: facts.witnesses_present ?? null,
      witness_details: "",
      injuries_reported: facts.injuries_reported ?? null,
      injury_details: "",
    });
    setStep("ASK_REMAINING_DETAILS");
    addBotMessage("Just a few quick items before your estimated cost and photos:");
  };

  const submitRemainingDetails = () => {
    const r = remainingDetails;
    if (r.third_party_involved == null || r.police_reported == null || r.witnesses_present == null || r.injuries_reported == null) return;
    addUserMessage("Here are the remaining details.");
    updateForm({
      third_party_involved: r.third_party_involved,
      third_party_details: r.third_party_involved === "Yes" ? (r.third_party_details || "Not specified") : "N/A",
      third_party_fled: r.third_party_involved === "Yes" ? "Unknown" : "N/A",
      other_vehicle_position: r.third_party_involved === "Yes" ? "Not specified" : "N/A",
      police_reported: r.police_reported,
      police_ob_number: r.police_reported === "Yes" ? (r.police_ob_number || "Not provided") : "N/A",
      witnesses_present: r.witnesses_present,
      witness_details: r.witnesses_present === "Yes" ? (r.witness_details || "Not specified") : "N/A",
      injuries_reported: r.injuries_reported,
      injury_details: r.injuries_reported === "Yes" ? (r.injury_details || "Not specified") : "N/A",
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
      // Rare fallback -- the claimant still hasn't given a date/location
      // after the one follow-up round. Best-effort: whatever they type here
      // becomes the location; the date falls back to today rather than
      // blocking submission entirely.
      if (!formDataRef.current.incident_location) updateForm({ incident_location: val });
      if (!formDataRef.current.incident_date) updateForm({ incident_date: format(new Date(), "yyyy-MM-dd") });
      if (!formDataRef.current.driver_name) updateForm({ driver_name: memberName });
      setStep("PROCESSING");
      triggerCoverageCheck();
    }
  };

  // --- API STEPS ---

  const triggerCoverageCheck = async () => {
    await addBotMessage(getRand(RESPONSES.ANALYZING_COVERAGE));
    // The shared AI server this runs against can occasionally take a couple
    // of minutes under load -- without this, a long wait with no feedback
    // looks identical to the page being stuck.
    const stillLoadingTimer = setTimeout(() => {
      addBotMessage("Still loading...");
    }, 15000);
    try {
      // Use the Ref value to ensure the description is present
      const result = await checkCoverage(formDataRef.current);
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
            <Button 
              className="w-full bg-primary font-bold py-6 shadow-lg shadow-primary/20" 
              onClick={() => fetchPolicyAndConfirm(result.policy_number, result.check_id)}
            >
              Proceed to Claim Creation
            </Button>
          </div>
        );
      } else {
        await addBotMessage(`Coverage Denied`,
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

      // Using Ref values here ensures the UI shows the correct confirmed details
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
      // Construct payload directly from the Ref to avoid stale state/blanks
      const current = formDataRef.current;
      const claimPayload = {
        coverage_check_id: covId,
        member_id: current.member_id,
        policy_id: polId,
        incident_date: current.incident_date,
        incident_location: current.incident_location,
        brief_description: current.brief_description,
        claim_type: current.claim_type,
        filed_by_analyst_id: analystMode ? (getSessionId("analyst") || undefined) : undefined,
      };

      const result = await createClaim(claimPayload);
      if (result.success) {
        updateForm({ claim_id: result.claim_id });
        // assessor_assignment has no assessor_name at all when none was
        // available to auto-assign (assigned: false, reason: "...") --
        // reading assessor_name[0] unconditionally for the avatar initial
        // threw a TypeError in that case, which the catch block below
        // reported as "Claim registration failed" even though the claim had
        // already been created successfully. Render a neutral "pending
        // assignment" state instead of crashing when that happens.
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
    // A member self-filing must attach photos; an analyst filing over the
    // phone has none to attach in the moment, so this guard would otherwise
    // silently block every phone-filed submission.
    if (selectedPhotos.length === 0 && !analystMode) return;

    // 1. Show the user's action on the right side
    addUserMessage(
      selectedPhotos.length > 0 ? `Uploading ${selectedPhotos.length} photos and submitting report.` : "Submitting report — no photos attached yet.",
        <div className="grid grid-cols-2 gap-2 mt-2">
            {selectedPhotos.map((f, i) => (
                <div key={i} className="text-[9px] bg-white/10 p-1 rounded border border-white/20 overflow-hidden text-ellipsis whitespace-nowrap">
                   {f.name}
                </div>
            ))}
        </div>
    );

    // 2. Clear photos and hide the upload UI immediately
    setStep("FINALIZING");
    setPhotos([]);
    const finalIdDocument = idDocument;
    setIdDocument(null);

    // 3. Bot responds
    await addBotMessage(getRand(RESPONSES.SUBMITTING));

    try {
      // Read from the ref, not the `formData` state -- the cost estimate is
      // updated via updateForm() in the same click handler that calls this
      // function, so the `formData` state closure here would still be one
      // render behind and submit a stale (pre-estimate) value.
      const current = formDataRef.current;
      const result = await submitMemberClaim({
        claim_id: current.claim_id,
        member_id: current.member_id,
        narrative: current.narrative,
        estimated_cost: Number(current.estimated_cost),
        location: current.incident_location,
        incident_date: current.incident_date,
        photos: selectedPhotos,
        third_party_involved: current.third_party_involved,
        third_party_details: current.third_party_details,
        third_party_fled: current.third_party_fled,
        other_vehicle_position: current.other_vehicle_position,
        police_reported: current.police_reported,
        police_ob_number: current.police_ob_number,
        witnesses_present: current.witnesses_present,
        witness_details: current.witness_details,
        injuries_reported: current.injuries_reported,
        injury_details: current.injury_details,
        id_document: finalIdDocument || undefined,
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

  const Layout = analystMode ? AnalystLayout : MemberLayout;

  return (
    <Layout>
      <div className="flex flex-col h-[calc(100vh-64px)] bg-background">
        <div className="px-6 py-3 border-b bg-card flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className={`size-2 rounded-full animate-pulse ${step === "FINISHED" ? 'bg-emerald-500' : 'bg-primary'}`}></div>
            <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
              {analystMode ? `Filing for ${memberName !== "Member" ? memberName : "caller"}` : "Xenova Agentic AI Claims Handler"}
            </span>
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
                <div className={`max-w-[85%] rounded-2xl px-5 py-3 shadow-sm ${
                  m.sender === "bot" ? "bg-card text-foreground border border-primary/10" : "bg-primary text-primary-foreground shadow-primary/20"
                }`}>
                  {m.text && <p className="text-sm leading-relaxed whitespace-pre-wrap">{m.text}</p>}
                  {m.component}
                </div>
              </div>
            ))}

            {step === "ASK_REMAINING_DETAILS" && (
              <div className="flex justify-start gap-3">
                <Avatar className="size-8 bg-primary text-primary-foreground flex items-center justify-center"><span className="material-symbols-outlined text-sm">psychology</span></Avatar>
                <div className="bg-card border rounded-2xl p-5 w-full max-w-[85%] shadow-lg space-y-4">
                  {remainingDetails.third_party_involved == null && (
                    <div>
                      <p className="text-xs font-bold mb-1.5">Was another party involved (another vehicle, pedestrian, or object)?</p>
                      <div className="flex gap-2">
                        <Button size="sm" variant={remainingDetails.third_party_involved === "Yes" ? "default" : "outline"} className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, third_party_involved: "Yes" }))}>Yes</Button>
                        <Button size="sm" variant="outline" className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, third_party_involved: "No" }))}>No</Button>
                      </div>
                    </div>
                  )}
                  {remainingDetails.third_party_involved === "Yes" && !remainingDetails.third_party_details && (
                    <div>
                      <label className="text-[10px] text-muted-foreground mb-1 block">Other party's details (registration, vehicle type — or "unknown")</label>
                      <Input value={remainingDetails.third_party_details} onChange={(e) => setRemainingDetails((r) => ({ ...r, third_party_details: e.target.value }))} />
                    </div>
                  )}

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

                  {remainingDetails.witnesses_present == null && (
                    <div>
                      <p className="text-xs font-bold mb-1.5">Were there any witnesses?</p>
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

                  {remainingDetails.injuries_reported == null && (
                    <div>
                      <p className="text-xs font-bold mb-1.5">Was anyone injured?</p>
                      <div className="flex gap-2">
                        <Button size="sm" variant={remainingDetails.injuries_reported === "Yes" ? "default" : "outline"} className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, injuries_reported: "Yes" }))}>Yes</Button>
                        <Button size="sm" variant="outline" className="rounded-full font-bold" onClick={() => setRemainingDetails((r) => ({ ...r, injuries_reported: "No" }))}>No</Button>
                      </div>
                    </div>
                  )}
                  {remainingDetails.injuries_reported === "Yes" && (
                    <div>
                      <label className="text-[10px] text-muted-foreground mb-1 block">Briefly describe the injuries</label>
                      <Input value={remainingDetails.injury_details} onChange={(e) => setRemainingDetails((r) => ({ ...r, injury_details: e.target.value }))} />
                    </div>
                  )}

                  <Button
                    className="w-full bg-primary font-bold py-6"
                    disabled={remainingDetails.third_party_involved == null || remainingDetails.police_reported == null || remainingDetails.witnesses_present == null || remainingDetails.injuries_reported == null}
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
                  <label className="text-[10px] text-muted-foreground mb-1 block">Estimated cost (KES)</label>
                  <Input
                    type="number"
                    className="mb-4"
                    placeholder="e.g. 150000"
                    value={finalCostInput}
                    onChange={(e) => setFinalCostInput(e.target.value)}
                  />

                  <label className="text-[10px] text-muted-foreground mb-1 block">
                    Damage photos {
                      analystMode
                        ? "(optional — assessor will capture these on-site)"
                        : narrativeSuggestsNoPhotosNeeded(formDataRef.current.narrative)
                          ? "(optional — there's no vehicle to photograph for a theft/fire claim)"
                          : ""
                    }
                  </label>
                  <Input
                    type="file"
                    multiple
                    accept="image/*"
                    className="mb-4"
                    onChange={(e) => {
                      const newFiles = Array.from(e.target.files || []);
                      // Append, don't replace -- reopening the picker to add
                      // more photos shouldn't silently discard ones already
                      // chosen. Dedupe on name+size so re-picking the same
                      // file twice doesn't double it up.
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
                              <button
                                type="button"
                                onClick={() => setPhotos((prev) => prev.filter((_, pi) => pi !== i))}
                                className="absolute -top-1.5 -right-1.5 size-4 rounded-full bg-destructive text-white flex items-center justify-center text-[9px] leading-none"
                                title="Remove this photo"
                              >
                                <span className="material-symbols-outlined text-[11px]">close</span>
                              </button>
                            </div>
                          ))}
                      </div>
                  )}

                  <div className="border-t pt-4 mt-2 mb-2 space-y-3">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Supporting Documents (optional)</p>
                    <div>
                      <label className="text-[10px] text-muted-foreground mb-1 block">National ID / Driving Licence photo</label>
                      <Input type="file" accept="image/*" className="text-xs" onChange={(e) => setIdDocument(e.target.files?.[0] || null)} />
                      {idDocument && <p className="text-[10px] text-emerald-600 mt-1"> {idDocument.name}</p>}
                    </div>
                  </div>

                  <Button
                    className="w-full bg-primary font-bold py-6"
                    disabled={(!analystMode && photos.length === 0 && !narrativeSuggestsNoPhotosNeeded(formDataRef.current.narrative)) || isTyping || !finalCostInput}
                    onClick={() => {
                      updateForm({ estimated_cost: finalCostInput });
                      handleFinalSubmit(photos);
                    }}
                  >
                    Submit Claim
                  </Button>
                </div>
              </div>
            )}

            {step === "MEMBER_SEARCH" && (
              <div className="flex justify-start gap-3">
                <Avatar className="size-8 bg-primary text-primary-foreground flex items-center justify-center"><span className="material-symbols-outlined text-sm">support_agent</span></Avatar>
                <div className="bg-card border rounded-2xl p-5 w-full max-w-[85%] shadow-lg">
                  <div className="relative mb-3">
                    <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[18px]">search</span>
                    <Input
                      className="pl-10"
                      placeholder="Name, phone number, or member ID..."
                      value={memberQuery}
                      onChange={(e) => runMemberSearch(e.target.value)}
                      autoFocus
                    />
                  </div>
                  {searchingMembers && (
                    <p className="text-xs text-muted-foreground italic px-1">Searching...</p>
                  )}
                  {!searchingMembers && memberQuery.trim().length >= 2 && memberResults.length === 0 && (
                    <p className="text-xs text-muted-foreground italic px-1">No members found matching "{memberQuery}".</p>
                  )}
                  <div className="space-y-2 mt-2">
                    {memberResults.map((m) => (
                      <button
                        key={m.member_id}
                        onClick={() => handleMemberSelected(m)}
                        className="w-full flex items-center gap-3 p-3 rounded-xl border border-border hover:border-primary hover:bg-primary/5 transition-colors text-left"
                      >
                        <div className="size-9 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-xs shrink-0">
                          {m.name?.split(" ").map((n) => n[0]).join("").slice(0, 2)}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-bold text-foreground truncate">{m.name}</p>
                          <p className="text-xs text-muted-foreground">{m.member_id} • {m.phone}</p>
                        </div>
                        <span className="material-symbols-outlined text-muted-foreground text-[18px]">chevron_right</span>
                      </button>
                    ))}
                  </div>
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
            {step === "ASK_LOCATION_DATE_FALLBACK" && inputValue.trim().length >= 3 && (() => {
              const suggestions = findSimilarRoads(inputValue);
              if (suggestions.length === 0) return null;
              return (
                <div className="mb-2">
                  <p className="text-[10px] font-bold uppercase text-muted-foreground mb-1">
                    Did you mean one of these roads?
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {suggestions.map((road) => (
                      <button
                        key={road}
                        type="button"
                        onClick={() => setInputValue(road)}
                        className="text-xs font-semibold px-3 py-1.5 rounded-full border border-primary/30 text-primary bg-primary/5 hover:bg-primary/10 transition-colors"
                      >
                        {road}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })()}
            <div className="flex gap-3 items-end">
              {(() => {
                const inputDisabled = ["ASK_TYPE", "ASK_REMAINING_DETAILS", "ASK_FINAL_STEP", "MEMBER_SEARCH", "FINISHED", "PROCESSING", "FINALIZING"].includes(step);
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
    </Layout>
  );
}