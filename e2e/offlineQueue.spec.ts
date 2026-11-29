import type { Page } from "@playwright/test";
import { createDocument, createWorkspace, expect, inviteAndAccept, newUserContext, registerAndSignIn, signIn, test } from "./support/helpers";

const body = (page: Page) => page.getByRole("textbox", { name: "Document body" });
const status = (page: Page) => page.getByTestId("sync-status");

async function signOut(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: /Account menu/ }).first().click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL(/\/sign-in/);
}

test("unsynced edits stay with the person who typed them on a shared browser", async ({ page, context, browser }) => {
  const writer = await registerAndSignIn(page, "First");
  const workspaceId = await createWorkspace(page, "Shared computer");
  const second = await newUserContext(browser, "Second");
  await inviteAndAccept(page, workspaceId, second, "editor");
  await page.goto(`/w/${workspaceId}`);
  const documentId = await createDocument(page);
  await body(page).click();
  await page.keyboard.type("Saved by the first person. ");
  await expect(status(page)).toHaveAttribute("data-state", "Saved");

  // The first person types offline and closes the tab before anything reaches the server.
  await context.setOffline(true);
  await expect(status(page)).toHaveAttribute("data-state", "Offline");
  await page.keyboard.type("Unsent draft.");
  await expect(status(page)).toHaveAttribute("title", /unsynced change/);
  await page.waitForTimeout(500); // the batch timer and the IndexedDB write
  await page.close();
  await context.setOffline(false);

  // Someone else uses the same browser. The draft is neither shown to them nor sent under their name.
  const next = await context.newPage();
  await signOut(next);
  await signIn(next, second.user);
  await expect(next.getByRole("button", { name: /Account menu/ }).first()).toBeVisible();
  await next.goto(`/d/${documentId}`);
  await expect(body(next)).toContainText("Saved by the first person.");
  await expect(status(next)).toHaveAttribute("data-state", "Saved");
  await next.waitForTimeout(1500);
  await expect(body(next)).not.toContainText("Unsent draft.");
  await second.page.goto(`/d/${documentId}`);
  await expect(body(second.page)).toContainText("Saved by the first person.");
  await expect(body(second.page)).not.toContainText("Unsent draft.");

  // It was not thrown away: it syncs when its author comes back.
  await signOut(next);
  await signIn(next, writer);
  await expect(next.getByRole("button", { name: /Account menu/ }).first()).toBeVisible();
  await next.goto(`/d/${documentId}`);
  await expect(body(next)).toContainText("Unsent draft.");
  await expect(status(next)).toHaveAttribute("data-state", "Saved");
  await expect(body(second.page)).toContainText("Unsent draft.");
  await second.context.close();
});
