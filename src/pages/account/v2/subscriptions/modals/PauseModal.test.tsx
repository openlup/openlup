import { render, screen } from "@testing-library/react";
import i18next from "i18next";
import type { ComponentProps } from "react";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it, vi } from "vitest";

import { PauseModal } from "./PauseModal";

const testI18n = i18next.createInstance();
void testI18n.init({
  lng: "en",
  initAsync: false,
  resources: { en: { account: { dashboard: { panels: { subscriptions: { pauseModal: {
    durations: { "2_weeks": "2 weeks", "1_month": "1 month", indefinite: "Indefinite" },
  } } } } } } },
});

function renderPauseModal(props: Pick<ComponentProps<typeof PauseModal>, "pausePresets"> = {}) {
  render(
    <I18nextProvider i18n={testI18n}>
      <PauseModal
        subscription={{ subscriptionId: "s1" } as ComponentProps<typeof PauseModal>["subscription"]}
        open
        onOpenChange={vi.fn()}
        onAction={vi.fn()}
        {...props}
      />
    </I18nextProvider>,
  );
}

describe("PauseModal", () => {
  it("offers the three legacy presets and selects two weeks by default", () => {
    renderPauseModal();

    expect(screen.getAllByRole("radio").map((option) => option.getAttribute("value")))
      .toEqual(["2_weeks", "1_month", "indefinite"]);
    expect(screen.getByRole("radio", { name: "2 weeks" })).toBeChecked();
  });

  it("shows 61 days and selects the first allowed preset if the host default is absent", () => {
    renderPauseModal({ pausePresets: { allowed: ["2_months", "1_month"], default: "2_weeks" } });

    expect(screen.getByRole("radio", { name: "61 days" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "1 month" })).not.toBeChecked();
  });
});
