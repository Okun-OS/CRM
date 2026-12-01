import Link from "next/link";
import { cn } from "@/lib/cn";

/** Lokale Unternavigation im Bereich Leads (Leitfaden §10: keine permanente Sidebar). */
export function LeadsSubnav({ active, showSetter }: { active: "leads" | "setter"; showSetter: boolean }) {
  if (!showSetter) return null;
  const items = [
    { key: "leads", href: "/leads", label: "Alle Leads" },
    { key: "setter", href: "/leads/setter", label: "WhatsApp-Setter" },
  ] as const;
  return (
    <nav aria-label="Leads" className="flex gap-1 rounded-lg bg-ink-100/70 p-1 text-sm sm:inline-flex">
      {items.map((item) => (
        <Link
          key={item.key}
          href={item.href}
          aria-current={active === item.key ? "page" : undefined}
          className={cn(
            "rounded-md px-3 py-1.5 font-medium transition-colors",
            active === item.key ? "bg-white text-ink-900 shadow-sm" : "text-ink-500 hover:text-ink-800",
          )}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
