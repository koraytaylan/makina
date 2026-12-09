/** The two ways the Now view says time: a running clock and a coarse age. */
import { expect, test } from "bun:test"
import { ageOfMs, agoText, clockOfMs, clockText } from "../src/nowViewText.ts"

/** Durations, each named by what it is, so the tables below read as text. */
const D = {
  s45: 45_000,
  s48: 48_000,
  s59: 59_999,
  m1: 60_000,
  m1s59: 119_000,
  m4s12: 252_000,
  m12: 760_000,
  m38s20: 2_300_000,
  m59: 3_540_000,
  m59s59: 3_599_000,
  h1: 3_600_000,
  h1m4s59: 3_899_000,
  h2m10: 7_800_000,
  h3: 10_800_000,
  h10m30: 37_800_000,
  d1: 86_400_000,
  d2h5: 190_800_000,
  h1m2: 3_720_000,
  m14: 840_000,
  past: -1000,
}

test("a running clock is m:ss under an hour and 1h 04m from an hour on", () => {
  expect(clockOfMs(0)).toBe("0:00")
  expect(clockOfMs(D.s48)).toBe("0:48")
  expect(clockOfMs(D.s59)).toBe("0:59")
  expect(clockOfMs(D.m1)).toBe("1:00")
  expect(clockOfMs(D.m4s12)).toBe("4:12")
  expect(clockOfMs(D.m38s20)).toBe("38:20")
  expect(clockOfMs(D.m59s59)).toBe("59:59")
  expect(clockOfMs(D.h1)).toBe("1h 00m")
  expect(clockOfMs(D.h1m4s59)).toBe("1h 04m")
  expect(clockOfMs(D.h10m30)).toBe("10h 30m")
  expect(clockOfMs(D.past)).toBe("0:00")
  expect(clockText(D.h1m2, 0)).toBe("1h 02m")
})

test("an age is coarse: seconds, minutes, hours with minutes, days", () => {
  expect(ageOfMs(D.s45)).toBe("45s")
  expect(ageOfMs(D.s59)).toBe("59s")
  expect(ageOfMs(D.m1)).toBe("1m")
  expect(ageOfMs(D.m12)).toBe("12m")
  expect(ageOfMs(D.m59)).toBe("59m")
  expect(ageOfMs(D.h2m10)).toBe("2h 10m")
  expect(ageOfMs(D.d1)).toBe("1d")
  expect(ageOfMs(D.d2h5)).toBe("2d")
  expect(agoText(D.m14, 0)).toBe("14m ago")
})
