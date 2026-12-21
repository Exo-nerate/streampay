import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn } from "storybook/test";

import CashOutPanel from "./CashOutPanel";

const meta = {
  title: "Streams/CashOutPanel",
  component: CashOutPanel,
  tags: ["autodocs"],
  args: {
    streamId: "42",
    availableAmount: "6000000000",
    assetCode: "XLM",
    anchors: [
      { homeDomain: "anchor-a.example", displayName: "Anchor A", feePercent: "0.01" },
      { homeDomain: "anchor-b.example", displayName: "Anchor B", feePercent: "0.06" },
    ],
    onCashOut: fn(),
  },
} satisfies Meta<typeof CashOutPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const HighFeeWarning: Story = {
  args: {
    anchors: [{ homeDomain: "anchor-b.example", displayName: "Anchor B", feePercent: "0.06" }],
  },
};

export const NoAnchors: Story = {
  args: { anchors: [] },
};
