import { expect, test } from "bun:test";

const styles = async () => Bun.file(new URL("../static/styles.css", import.meta.url)).text();

test("table styling keeps stable compact controls without prohibited decoration", async () => {
  const css = await styles();
  expect(css).not.toContain("gradient");
  expect(css).not.toContain(".orb");
  expect(css).toContain("letter-spacing: 0");
  expect(css).toContain("--card-width:");
  expect(css).toContain("grid-template-columns: repeat(7, minmax(70px, 1fr))");
  expect(css).toContain("grid-template-columns: repeat(3, minmax(0, 1fr))");
  expect(css).toContain("--control-height:");

  const radii = [...css.matchAll(/border-radius:\s*(\d+)px/g)]
    .map((match) => Number(match[1]));
  expect(radii.length).toBeGreaterThan(0);
  expect(Math.max(...radii)).toBeLessThanOrEqual(8);
});

test("portrait and landscape layouts have explicit responsive rules", async () => {
  const css = await styles();
  expect(css).toContain("@media (orientation: landscape)");
  expect(css).toContain("@media (max-width:");
  expect(css).toContain("#185b3a");
  expect(css).toContain("#b4232f");
  expect(css).toContain("#d7a72e");
});
