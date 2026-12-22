// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { BillingSummaryWire } from "@moat8/contract";
import { RecentTransactions } from "../src/billing/RecentTransactions.js";

afterEach(cleanup);
it("uses each transaction's historic tariff and only separate external actions on non-clickable rows", () => {
 const data: BillingSummaryWire = {
  enforcement_enabled:false,
  plan:{plan:"free",connection_limit:3,connection_usage:0,over_limit:false,effective_until:null,next_change_at:null,server_time:"2026-10-15T00:00:00.000Z"},
  subscriptions:[],checkout:{state:"none",attempt_id:null,reference:null,interval:null,transaction_id:null},permitted_intervals:["monthly","yearly"],
  transactions: (["paid","failed","pending","canceled","checking","paid"] as const).map((outcome,index)=>({
   id:`ec1c19ce-160c-4d5e-b765-09023446700${index}`,source:"paddle",subscription_id:null,interval:index === 0 ? "yearly" : "monthly",invoice_available:index === 0,
   created_at:"2026-10-15T12:00:00.000Z",updated_at:"2026-10-15T13:00:00.000Z",collected_at:null,currency:"USD",
   purchase_amount:index === 5 ? "0" : "10000",payable_amount:index === 5 ? "0" : "11200",collected_amount:index === 5 ? "0" : "11200",outcome,
  })),
 };
 render(<RecentTransactions data={data}/>);
 expect(screen.getByText("Pro (Annually)")).toBeTruthy();
 expect(screen.getAllByText("Pro (monthly)")).toHaveLength(2);
 expect(screen.getAllByText("$100.00")).toHaveLength(2);
 expect(screen.getByText("$0.00")).toBeTruthy();
 expect(screen.queryByText(/112|ec1c19ce|pending|canceled|checking|Purchase|Payable|Collected/)).toBeNull();
 const invoice=screen.getByRole("link",{name:/Invoice for/});
 expect(invoice.getAttribute("href")).toBe("/api/dashboard/billing/transactions/ec1c19ce-160c-4d5e-b765-090234467000/invoice");
 const recovery=screen.getByRole("link",{name:/Fix payment/});
 expect(recovery.getAttribute("href")).toBe("/api/dashboard/billing/portal");
 for(const link of [invoice,recovery]) {
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  expect(link.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
 }
 expect(screen.getByRole("button",{name:"Invoice"}).hasAttribute("disabled")).toBe(true);
 for(const row of screen.getAllByRole("listitem")) {
  expect(row.hasAttribute("tabindex")).toBe(false);
  expect(row.closest("a")).toBeNull();
  expect(row.querySelector("time")?.getAttribute("dateTime")).toBe("2026-10-15T12:00:00.000Z");
 }
});
