// The exact decimal a JSON number's text denotes, so a rounded number cannot compare equal.
const decimal = (text: string): string => {
  const [mantissa = "", exponent = "0"] = text.toLowerCase().split("e");
  const [whole = "", fraction = ""] = mantissa.replace("-", "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const kept = digits.slice(0, end);
  if (!kept) return "0";
  return `${text.startsWith("-") ? "-" : ""}${kept}e${Number(exponent) - fraction.length + digits.length - kept.length}`;
};

/** Compare the source token from JSON.parse with the number we would persist. */
export function exactJsonNumber(value: number, source: string | undefined): boolean {
  return !!source && Number.isFinite(value) && decimal(source) === decimal(String(value));
}
