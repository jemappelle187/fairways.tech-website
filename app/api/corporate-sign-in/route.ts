import { receiveSignIn } from "../../../lib/corporateSignIn";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

export const POST = receiveSignIn;
