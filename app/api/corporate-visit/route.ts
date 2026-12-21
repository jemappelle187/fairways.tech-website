import { receiveVisit, preflight, visitorNumber, checkNumber } from "../../../lib/corporateVisit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

export const OPTIONS = preflight;
export const GET = visitorNumber;
export const PUT = checkNumber;
export const POST = receiveVisit;
