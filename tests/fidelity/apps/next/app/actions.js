"use server";
import { redirect } from "next/navigation";

export async function action(form) {
  redirect(`/products/${encodeURIComponent(String(form.get("word") ?? "none"))}?from=action`);
}
