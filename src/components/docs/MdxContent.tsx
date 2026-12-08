import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import Link from "next/link";
import * as runtime from "react/jsx-runtime";
import { evaluate } from "@mdx-js/mdx";
import remarkGfm from "remark-gfm";
import { resolveDocHref } from "@/lib/docs";

/**
 * Renderiza una página .mdx de docs/conexion con equivalentes propios de
 * los componentes de Mintlify que usa (Card, Note, Steps, ParamField…). Las
 * páginas son del repo, no de terceros: evaluarlas en el servidor es seguro.
 */

type MdNode = { type: string; meta?: string | null; data?: Record<string, unknown>; children?: MdNode[] };

/**
 * remark-rehype descarta el meta de los bloques de código (```json 200,
 * ```bash Pruebas). Se pasa como atributo para usarlo de título.
 */
function remarkCodeMeta() {
  return (tree: MdNode) => {
    const walk = (node: MdNode) => {
      if (node.type === "code" && node.meta) {
        node.data = { ...node.data, hProperties: { "data-meta": node.meta } };
      }
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

type CodeProps = { className?: string; children?: ReactNode; "data-meta"?: string };

function CodeBlock({ children }: { children?: ReactNode }) {
  const code = Children.only(children) as ReactElement<CodeProps>;
  const language = code.props.className?.replace(/^language-/, "") ?? "";
  const meta = code.props["data-meta"];
  const source = textOf(code.props.children).replace(/\n$/, "");
  const label = [language, meta].filter(Boolean).join(" · ");
  return (
    <figure className="docs-codeblock">
      {label ? <figcaption className="label-mono">{label}</figcaption> : null}
      <pre className="docs-code">
        <code>{source}</code>
      </pre>
    </figure>
  );
}

const CALLOUTS = {
  Note: { label: "Nota", tone: "note" },
  Info: { label: "Info", tone: "note" },
  Tip: { label: "Tip", tone: "tip" },
  Warning: { label: "Atención", tone: "warning" },
  Danger: { label: "Peligro", tone: "danger" },
} as const;

function callout(kind: keyof typeof CALLOUTS) {
  const { label, tone } = CALLOUTS[kind];
  function Callout({ children }: { children?: ReactNode }) {
    return (
      <aside className={`docs-callout docs-callout-${tone}`}>
        <span className="label-mono">{label}</span>
        <div>{children}</div>
      </aside>
    );
  }
  return Callout;
}

type FieldProps = {
  name?: string;
  query?: string;
  path?: string;
  body?: string;
  header?: string;
  type?: string;
  default?: string;
  required?: boolean;
  children?: ReactNode;
};

function Field({ name, query, path, body, header, type, required, children, ...rest }: FieldProps) {
  const location = query ? "query" : path ? "path" : body ? "body" : header ? "header" : null;
  const fieldName = name ?? query ?? path ?? body ?? header;
  return (
    <div className="docs-field">
      <div className="docs-field-head">
        <code className="docs-field-name">{fieldName}</code>
        {location ? <span className="label-mono">{location}</span> : null}
        {type ? <span className="label-mono">{type}</span> : null}
        {required ? <span className="label-mono docs-required">obligatorio</span> : null}
        {rest.default !== undefined ? (
          <span className="label-mono">
            default <code className="docs-field-default">{rest.default}</code>
          </span>
        ) : null}
      </div>
      <div className="docs-field-body">{children}</div>
    </div>
  );
}

function Example({ label }: { label: string }) {
  function ExampleBlock({ children }: { children?: ReactNode }) {
    return (
      <section className="docs-example">
        <h4 className="label-mono">{label}</h4>
        {children}
      </section>
    );
  }
  return ExampleBlock;
}

function heading(Tag: "h2" | "h3" | "h4") {
  function Heading({ children }: { children?: ReactNode }) {
    const id = slugify(textOf(children));
    return (
      <Tag id={id}>
        <a href={`#${id}`} className="docs-anchor">
          {children}
        </a>
      </Tag>
    );
  }
  return Heading;
}

export async function MdxContent({ source, slugs }: { source: string; slugs: ReadonlySet<string> }) {
  const { default: Content } = await evaluate(source, {
    ...runtime,
    remarkPlugins: [remarkGfm, remarkCodeMeta],
  });

  function DocLink({ href = "", children }: { href?: string; children?: ReactNode }) {
    const target = resolveDocHref(href, slugs);
    if (target.startsWith("/conexion/docs")) return <Link href={target}>{children}</Link>;
    const external = /^https?:\/\//.test(target);
    return (
      <a href={target} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
        {children}
      </a>
    );
  }

  const components = {
    a: DocLink,
    pre: CodeBlock,
    h2: heading("h2"),
    h3: heading("h3"),
    h4: heading("h4"),
    Note: callout("Note"),
    Info: callout("Info"),
    Tip: callout("Tip"),
    Warning: callout("Warning"),
    Danger: callout("Danger"),
    CardGroup: ({ children, cols = 2 }: { children?: ReactNode; cols?: number }) => (
      <div className="docs-cards" style={{ ["--cols" as string]: cols }}>
        {children}
      </div>
    ),
    Card: ({ title, href, children }: { title: string; href?: string; children?: ReactNode }) => {
      const inner = (
        <>
          <strong className="docs-card-title">{title}</strong>
          <span className="docs-card-body">{children}</span>
        </>
      );
      if (!href) return <div className="docs-card">{inner}</div>;
      return (
        <Link href={resolveDocHref(href, slugs)} className="docs-card">
          {inner}
        </Link>
      );
    },
    Steps: ({ children }: { children?: ReactNode }) => <ol className="docs-steps">{children}</ol>,
    Step: ({ title, children }: { title: string; children?: ReactNode }) => (
      <li className="docs-step">
        <strong className="docs-step-title">{title}</strong>
        <div>{children}</div>
      </li>
    ),
    AccordionGroup: ({ children }: { children?: ReactNode }) => (
      <div className="docs-accordions">{children}</div>
    ),
    Accordion: ({ title, children }: { title: string; children?: ReactNode }) => (
      <details className="docs-accordion">
        <summary>{title}</summary>
        <div>{children}</div>
      </details>
    ),
    CodeGroup: ({ children }: { children?: ReactNode }) => <div className="docs-codegroup">{children}</div>,
    ParamField: Field,
    ResponseField: Field,
    RequestExample: Example({ label: "Petición" }),
    ResponseExample: Example({ label: "Respuesta" }),
  };

  return <Content components={components} />;
}
