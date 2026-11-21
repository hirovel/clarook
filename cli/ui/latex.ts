// LaTeX 数学公式画成终端里的字符:符号换成 Unicode,上下标用上下标字符,
// 独立成行的公式把分式和求和号的上下限竖着排。认不出的命令返回 undefined,调用处显示原文。
import { visibleWidth } from "./text.js";

/** 一块排好的字符:若干行,加基线所在的行号。拼接时按基线对齐。 */
interface Box {
  lines: string[];
  base: number;
}
const box = (text: string): Box => ({ lines: [text], base: 0 });
const widthOf = (b: Box): number => Math.max(0, ...b.lines.map(visibleWidth));
const pad = (line: string, width: number, center = false): string => {
  const gap = Math.max(0, width - visibleWidth(line));
  const left = center ? Math.floor(gap / 2) : 0;
  return " ".repeat(left) + line + " ".repeat(gap - left);
};

function beside(boxes: Box[]): Box {
  const parts = boxes.filter((b) => b.lines.length > 1 || b.lines[0] !== "");
  if (parts.length === 0) return box("");
  if (parts.every((b) => b.lines.length === 1)) return box(parts.map((b) => b.lines[0]).join(""));
  const above = Math.max(...parts.map((b) => b.base));
  const below = Math.max(...parts.map((b) => b.lines.length - 1 - b.base));
  const lines: string[] = [];
  for (let row = -above; row <= below; row++)
    lines.push(parts.map((b) => pad(b.lines[b.base + row] ?? "", widthOf(b))).join(""));
  return { lines: lines.map((line) => line.trimEnd()), base: above };
}

/** 竖着叠起来,各自居中;base 指明哪一块的基线作整体的基线。 */
function stacked(parts: Box[], baseOf: number): Box {
  const width = Math.max(...parts.map(widthOf));
  const lines: string[] = [];
  let base = 0;
  parts.forEach((part, index) => {
    if (index === baseOf) base = lines.length + part.base;
    for (const line of part.lines) lines.push(pad(line, width, true));
  });
  return { lines, base };
}

const table = (source: string): Record<string, string> => {
  const words = source.trim().split(/\s+/);
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < words.length; i += 2) out[words[i] as string] = words[i + 1] as string;
  return out;
};

const SYMBOLS = table(`
alpha α beta β gamma γ delta δ epsilon ϵ varepsilon ε zeta ζ eta η theta θ vartheta ϑ iota ι kappa κ
lambda λ mu μ nu ν xi ξ pi π varpi ϖ rho ρ varrho ϱ sigma σ varsigma ς tau τ upsilon υ phi ϕ varphi φ
chi χ psi ψ omega ω Gamma Γ Delta Δ Theta Θ Lambda Λ Xi Ξ Pi Π Sigma Σ Upsilon Υ Phi Φ Psi Ψ Omega Ω
le ≤ leq ≤ ge ≥ geq ≥ ne ≠ neq ≠ approx ≈ equiv ≡ sim ∼ simeq ≃ cong ≅ propto ∝ ll ≪ gg ≫ prec ≺ succ ≻
times × div ÷ cdot · pm ± mp ∓ ast ∗ star ⋆ circ ∘ bullet ∙ oplus ⊕ otimes ⊗ odot ⊙ setminus ∖
to → rightarrow → leftarrow ← gets ← leftrightarrow ↔ Rightarrow ⇒ Leftarrow ⇐ Leftrightarrow ⇔
implies ⟹ iff ⟺ mapsto ↦ uparrow ↑ downarrow ↓ longrightarrow ⟶ longleftarrow ⟵ hookrightarrow ↪
infty ∞ partial ∂ nabla ∇ forall ∀ exists ∃ nexists ∄ emptyset ∅ varnothing ∅ in ∈ notin ∉ ni ∋
subset ⊂ supset ⊃ subseteq ⊆ supseteq ⊇ cup ∪ cap ∩ land ∧ wedge ∧ lor ∨ vee ∨ lnot ¬ neg ¬ top ⊤ bot ⊥
vdash ⊢ models ⊨ angle ∠ perp ⊥ parallel ∥ mid ∣ nmid ∤ therefore ∴ because ∵ ldots … cdots ⋯ dots …
vdots ⋮ ddots ⋱ prime ′ hbar ℏ ell ℓ Re ℜ Im ℑ aleph ℵ degree ° langle ⟨ rangle ⟩ lfloor ⌊ rfloor ⌋
lceil ⌈ rceil ⌉ lbrace { rbrace } lbrack [ rbrack ] vert | lvert | rvert | Vert ‖ lVert ‖ rVert ‖
sum ∑ prod ∏ coprod ∐ int ∫ iint ∬ iiint ∭ oint ∮ bigcup ⋃ bigcap ⋂ bigoplus ⨁ bigotimes ⨂
triangle △ square □ blacksquare ■ qed ∎ dagger † ddagger ‡ S § P ¶ checkmark ✓ backslash \\
{ { } } % % $ $ & & # # _ _ | ‖
`);
const OPERATORS = new Set(
  "sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh log ln lg exp det dim ker deg gcd lcm arg hom Pr lim liminf limsup max min sup inf argmax argmin mod".split(
    " ",
  ),
);
/** 独立成行时,上下限排在这些符号的正上方与正下方。 */
const LIMITS = new Set(
  "sum prod coprod bigcup bigcap bigoplus bigotimes int iint iiint oint lim liminf limsup max min sup inf argmax argmin".split(
    " ",
  ),
);
const WRAPPERS = new Set(
  "text textrm textbf textit texttt textsf mathrm mathbf mathit mathsf mathtt mathcal mathfrak mathscr boldsymbol bm operatorname mbox hbox displaystyle textstyle".split(
    " ",
  ),
);
const IGNORED = new Set(
  "left right big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr middle limits nolimits displaystyle textstyle scriptstyle nonumber notag".split(
    " ",
  ),
);
const SPACES: Record<string, string> = {
  ",": " ",
  ";": " ",
  ":": " ",
  " ": " ",
  "!": "",
  quad: "  ",
  qquad: "    ",
  enspace: " ",
  thinspace: " ",
};
const ACCENTS: Record<string, string> = {
  hat: "̂",
  widehat: "̂",
  bar: "̄",
  overline: "̅",
  underline: "̲",
  vec: "⃗",
  tilde: "̃",
  widetilde: "̃",
  dot: "̇",
  ddot: "̈",
  check: "̌",
  breve: "̆",
};
const BLACKBOARD = table("C ℂ H ℍ N ℕ P ℙ Q ℚ R ℝ Z ℤ E 𝔼 F 𝔽 1 𝟙");
const SUPERSCRIPT = table(
  "0 ⁰ 1 ¹ 2 ² 3 ³ 4 ⁴ 5 ⁵ 6 ⁶ 7 ⁷ 8 ⁸ 9 ⁹ + ⁺ - ⁻ = ⁼ ( ⁽ ) ⁾ a ᵃ b ᵇ c ᶜ d ᵈ e ᵉ f ᶠ g ᵍ h ʰ i ⁱ j ʲ k ᵏ l ˡ m ᵐ n ⁿ o ᵒ p ᵖ r ʳ s ˢ t ᵗ u ᵘ v ᵛ w ʷ x ˣ y ʸ z ᶻ T ᵀ ′ ′ ∗ * ∘ °",
);
const SUBSCRIPT = table(
  "0 ₀ 1 ₁ 2 ₂ 3 ₃ 4 ₄ 5 ₅ 6 ₆ 7 ₇ 8 ₈ 9 ₉ + ₊ - ₋ = ₌ ( ₍ ) ₎ a ₐ e ₑ h ₕ i ᵢ j ⱼ k ₖ l ₗ m ₘ n ₙ o ₒ p ₚ r ᵣ s ₛ t ₜ u ᵤ v ᵥ x ₓ",
);

/** 整段都有对应的上下标字符才换,否则写成 ^(…) 或 _(…)。 */
function script(text: string, map: Record<string, string>, mark: string): string {
  const chars = [...text.replace(/\s+/g, "")];
  if (chars.length && chars.every((char) => map[char] !== undefined))
    return chars.map((char) => map[char]).join("");
  return chars.length === 1 ? `${mark}${text}` : `${mark}(${text})`;
}
const simple = (text: string): boolean => /^[\p{L}\p{N}.]+$/u.test(text);
const wrap = (text: string): string => (simple(text) ? text : `(${text})`);

class Unknown extends Error {}

class Reader {
  private at = 0;
  constructor(
    private readonly source: string,
    private readonly display: boolean,
  ) {}

  private peek(): string {
    return this.source[this.at] ?? "";
  }
  private name(): string {
    const match = /^[A-Za-z]+\*?|^[\s\S]/.exec(this.source.slice(this.at));
    const name = match?.[0] ?? "";
    this.at += name.length;
    return name;
  }
  private skipSpaces(): void {
    while (/\s/.test(this.peek())) this.at++;
  }
  /** 花括号里的原文,不解析。 */
  private raw(): string {
    this.skipSpaces();
    if (this.peek() !== "{") return this.source[this.at++] ?? "";
    let depth = 0;
    const start = this.at + 1;
    for (; this.at < this.source.length; this.at++) {
      const char = this.source[this.at];
      if (char === "\\") this.at++;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) return this.source.slice(start, this.at++);
    }
    throw new Unknown();
  }
  private nested(source: string, display = this.display): Box {
    return new Reader(source, display).all();
  }
  /** 一个参数:花括号组,或单个记号。 */
  private argument(display = this.display): Box {
    this.skipSpaces();
    if (this.peek() === "{") return this.nested(this.raw(), display);
    return this.atom() ?? box("");
  }
  private flat(display = false): string {
    return this.argument(display).lines.join(" ");
  }

  all(): Box {
    const row: Box[] = [];
    const rows: Box[] = [];
    while (this.at < this.source.length) {
      if (this.source.startsWith("\\\\", this.at)) {
        this.at += 2;
        rows.push(beside(row.splice(0)));
        continue;
      }
      const item = this.atom();
      if (item) row.push(this.scripts(item));
    }
    if (!rows.length) return beside(row);
    rows.push(beside(row));
    return { lines: rows.flatMap((part) => part.lines), base: 0 };
  }

  /** 紧跟在后面的上下标。 */
  private scripts(base: Box, limits = false): Box {
    let upper: Box | undefined;
    let lower: Box | undefined;
    while (this.peek() === "^" || this.peek() === "_") {
      const kind = this.source[this.at++];
      const value = this.argument(false);
      if (kind === "^") upper = value;
      else lower = value;
    }
    if (!upper && !lower) return base;
    if (limits && this.display)
      return stacked([...(upper ? [upper] : []), base, ...(lower ? [lower] : [])], upper ? 1 : 0);
    const low = lower ? script(lower.lines.join(" "), SUBSCRIPT, "_") : "";
    const high = upper ? script(upper.lines.join(" "), SUPERSCRIPT, "^") : "";
    return beside([base, box(low + high)]);
  }

  private atom(): Box | undefined {
    const char = this.source[this.at++] as string;
    if (/\s/.test(char)) {
      this.skipSpaces();
      return box(" ");
    }
    if (char === "{") {
      this.at--;
      return this.nested(this.raw());
    }
    if (char === "}") throw new Unknown();
    if (char === "&") return box(" ");
    if (char === "~") return box(" ");
    if (char === "-") return box("−");
    if (char === "'") return box("′");
    if (char !== "\\") return box(char);
    return this.command(this.name());
  }

  private command(name: string): Box | undefined {
    if (name in SPACES) return box(SPACES[name] as string);
    if (IGNORED.has(name)) {
      // \left. 与 \right. 是不画出来的定界符。
      if ((name === "left" || name === "right") && this.peek() === ".") this.at++;
      return undefined;
    }
    if (name === "frac" || name === "dfrac" || name === "tfrac" || name === "cfrac") {
      const top = this.argument();
      const bottom = this.argument();
      if (!this.display || name === "tfrac")
        return box(`${wrap(top.lines.join(" "))}/${wrap(bottom.lines.join(" "))}`);
      const rule = box("─".repeat(Math.max(widthOf(top), widthOf(bottom))));
      return stacked([top, rule, bottom], 1);
    }
    if (name === "binom" || name === "dbinom" || name === "tbinom")
      return box(`(${this.flat()} choose ${this.flat()})`);
    if (name === "sqrt") {
      this.skipSpaces();
      let degree = "";
      if (this.peek() === "[") {
        const end = this.source.indexOf("]", this.at);
        if (end === -1) throw new Unknown();
        degree = script(this.source.slice(this.at + 1, end), SUPERSCRIPT, "");
        this.at = end + 1;
      }
      return box(`${degree}√${wrap(this.flat())}`);
    }
    if (name === "mathbb") {
      const text = this.raw();
      return box([...text].map((char) => BLACKBOARD[char] ?? char).join(""));
    }
    if (name === "text" || name === "textrm" || name === "mbox" || name === "hbox")
      return box(this.raw());
    if (WRAPPERS.has(name)) return this.argument();
    if (name in ACCENTS) {
      const text = this.flat();
      const mark = ACCENTS[name] as string;
      // 上划线与下划线盖住每个字,其余重音只标在第一个字上。
      return box(
        name === "overline" || name === "underline"
          ? [...text].map((char) => char + mark).join("")
          : text.replace(/^./u, (first) => first + mark),
      );
    }
    if (name === "begin") return this.environment(this.raw());
    if (name === "not") {
      const next = this.atom();
      return next ? box(`${next.lines.join(" ")}̸`) : undefined;
    }
    if (OPERATORS.has(name)) return this.scripts(box(name), LIMITS.has(name));
    const symbol = SYMBOLS[name];
    if (symbol === undefined) throw new Unknown();
    return LIMITS.has(name) ? this.scripts(box(symbol), true) : box(symbol);
  }

  private environment(name: string): Box {
    const close = `\\end{${name}}`;
    const end = this.source.indexOf(close, this.at);
    if (end === -1) throw new Unknown();
    let body = this.source.slice(this.at, end);
    this.at = end + close.length;
    // array 的列格式参数不是内容。
    if (name === "array") body = body.replace(/^\s*\{[^}]*\}/, "");
    const rows = body
      .split("\\\\")
      .map((row) => row.split("&").map((cell) => this.nested(cell.trim(), false).lines.join(" ")))
      .filter((row) => row.some(Boolean));
    if (!rows.length) return box("");
    const columns = Math.max(...rows.map((row) => row.length));
    const widths = Array.from({ length: columns }, (_, i) =>
      Math.max(...rows.map((row) => visibleWidth(row[i] ?? ""))),
    );
    const matrix = /matrix$|^array$/.test(name);
    const lines = rows.map((row) =>
      widths
        .map((width, i) => pad(row[i] ?? "", width, matrix))
        .join(matrix ? "  " : " ")
        .trimEnd(),
    );
    const edges: Record<string, [string, string, string, string, string, string, string, string]> =
      {
        pmatrix: ["⎛", "⎜", "⎝", "(", "⎞", "⎟", "⎠", ")"],
        bmatrix: ["⎡", "⎢", "⎣", "[", "⎤", "⎥", "⎦", "]"],
        Bmatrix: ["⎧", "⎨", "⎩", "{", "⎫", "⎬", "⎭", "}"],
        vmatrix: ["│", "│", "│", "│", "│", "│", "│", "│"],
        Vmatrix: ["‖", "‖", "‖", "‖", "‖", "‖", "‖", "‖"],
        cases: ["⎧", "⎨", "⎩", "{", "", "", "", ""],
      };
    const edge = edges[name];
    const base = Math.floor((lines.length - 1) / 2);
    if (!edge) return { lines, base };
    const width = Math.max(...lines.map(visibleWidth));
    const side = (index: number, offset: number): string => {
      if (lines.length === 1) return edge[offset + 3] as string;
      if (index === 0) return edge[offset] as string;
      if (index === lines.length - 1) return edge[offset + 2] as string;
      // 花括号只有正中一行带尖,其余行是竖线。
      if ((name === "cases" || name === "Bmatrix") && index !== base) return "⎪";
      return edge[offset + 1] as string;
    };
    return {
      lines: lines.map((line, i) => {
        const right = edge[4] ? ` ${side(i, 4)}` : "";
        return `${side(i, 0)} ${right ? pad(line, width) : line}${right}`;
      }),
      base,
    };
  }
}

/** 把一段 LaTeX 数学公式画成字符。display 为真时按独立成行的公式排版,可能有多行。 */
export function renderLatex(
  source: string,
  options: { display?: boolean } = {},
): string | undefined {
  try {
    const result = new Reader(source.trim(), options.display === true).all();
    // 单行结果里连续的空格并成一个;多行结果靠空格对齐,不动。
    if (result.lines.length === 1) return (result.lines[0] as string).replace(/ {2,}/g, " ").trim();
    return result.lines.map((line) => line.trimEnd()).join("\n");
  } catch (error) {
    if (error instanceof Unknown) return undefined;
    throw error;
  }
}
