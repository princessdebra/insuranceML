import { useParams } from "react-router-dom";
import AnalystLayout from "@/layouts/AnalystLayout";
import RepairShopLayout from "@/layouts/RepairShopLayout";
import SiuLayout from "@/layouts/SiuLayout";
import ChatScreen from "@/components/hub/ChatScreen";

export function AnalystMessages() {
  const { threadId } = useParams();
  return <AnalystLayout><ChatScreen basePath="/analyst/messages" threadId={threadId} /></AnalystLayout>;
}

export function RepairShopMessages() {
  const { threadId } = useParams();
  return <RepairShopLayout><ChatScreen basePath="/repair-shop/messages" threadId={threadId} /></RepairShopLayout>;
}

export function SiuMessages() {
  const { threadId } = useParams();
  return <SiuLayout><ChatScreen basePath="/siu/messages" threadId={threadId} /></SiuLayout>;
}
