import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PageGrid, useInPageGrid, type PagePart } from "./page-grid";

/** A part of the page, as the thread panel and community settings' links are. */
function Part({ part }: { part: PagePart }) {
  useInPageGrid(part);
  return <aside />;
}

const grid = () => document.querySelector("[data-page-grid]");

describe("The page's grid", () => {
  it("says which of its parts it has as they're shown, and not once they've gone", () => {
    const { rerender } = render(<PageGrid className="grid" />);
    expect(grid()).toHaveClass("grid");
    expect(grid()).not.toHaveAttribute("data-with-thread");
    expect(grid()).not.toHaveAttribute("data-with-navigation");

    rerender(
      <PageGrid className="grid">
        <Part part="thread" />
      </PageGrid>,
    );
    expect(grid()).toHaveAttribute("data-with-thread");
    expect(grid()).not.toHaveAttribute("data-with-navigation");

    rerender(
      <PageGrid className="grid">
        <Part part="navigation" />
      </PageGrid>,
    );
    expect(grid()).not.toHaveAttribute("data-with-thread");
    expect(grid()).toHaveAttribute("data-with-navigation");
  });

  it("keeps saying it has a thread as one opens in place of another", () => {
    const { rerender } = render(
      <PageGrid>
        <Part key="m1" part="thread" />
      </PageGrid>,
    );
    rerender(
      <PageGrid>
        <Part key="m2" part="thread" />
      </PageGrid>,
    );
    expect(grid()).toHaveAttribute("data-with-thread");
  });

  it("leaves parts shown outside any page's grid to themselves", () => {
    render(<Part part="thread" />);
    expect(grid()).toBeNull();
  });
});
