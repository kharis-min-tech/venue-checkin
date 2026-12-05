/**
 * Countries a venue can be in. Ported from the reference's src/lib/countries.ts
 * — the UK and the countries Kharis has branches or partners in, so the
 * postcode rule can be applied only where postcodes exist.
 */

export const COUNTRIES = [
  { code: "GB", name: "United Kingdom", postcode: true },
  { code: "IE", name: "Ireland", postcode: true },
  { code: "FR", name: "France", postcode: true },
  { code: "DE", name: "Germany", postcode: true },
  { code: "NL", name: "Netherlands", postcode: true },
  { code: "ES", name: "Spain", postcode: true },
  { code: "IT", name: "Italy", postcode: true },
  { code: "PT", name: "Portugal", postcode: true },
  { code: "US", name: "United States", postcode: true },
  { code: "CA", name: "Canada", postcode: true },
  { code: "NG", name: "Nigeria", postcode: false },
  { code: "GH", name: "Ghana", postcode: false },
  { code: "SL", name: "Sierra Leone", postcode: false },
  { code: "KE", name: "Kenya", postcode: false },
  { code: "ZA", name: "South Africa", postcode: true },
  { code: "ZW", name: "Zimbabwe", postcode: false },
  { code: "UG", name: "Uganda", postcode: false },
  { code: "TZ", name: "Tanzania", postcode: false },
  { code: "CM", name: "Cameroon", postcode: false },
  { code: "CI", name: "Côte d'Ivoire", postcode: false }
];

const BY_CODE = new Map(COUNTRIES.map((c) => [c.code, c]));

export const countryName = (code) => BY_CODE.get(code)?.name ?? code ?? "";
export const countryNeedsPostcode = (code) => BY_CODE.get(code)?.postcode === true;
