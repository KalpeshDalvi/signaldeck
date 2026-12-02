"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { AlertProject } from "@/lib/project-alerts";
import "./project-picker.css";

type ProjectOption = Pick<AlertProject, "id" | "label" | "description" | "searchText">;

export function ProjectPicker({ options, selectedIds, action = "/alerts", minutes, at }: {
  options: ProjectOption[]; selectedIds: string[]; action?: string; minutes?: number; at?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<string[]>([]);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function togglePicker() {
    if (!open) {
      setQuery("");
      setDraft(selectedIds);
    }
    setOpen(!open);
  }

  function toggleProject(id: string) {
    setDraft(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id]);
  }

  const selected = options.filter(option => selectedIds.includes(option.id));
  const label = selected.length === 0 ? "All projects" : selected.length === 1 ? selected[0].label : `${selected.length} projects`;
  const needle = query.trim().toLowerCase();
  const matching = options.filter(option =>
    `${option.label} ${option.description} ${option.searchText}`.toLowerCase().includes(needle)
  );

  return <div className="project-picker" ref={wrapper} onKeyDown={event => {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    setOpen(false);
    trigger.current?.focus();
  }}>
    <button className="project-picker-trigger" ref={trigger} type="button" onClick={togglePicker}
      aria-expanded={open} aria-controls={open ? panelId : undefined} aria-label={`Filter projects, ${label}`}>
      <span className="project-picker-scope">Projects</span>
      <strong title={label}>{label}</strong>
      <span className="project-picker-chevron" aria-hidden="true" />
    </button>
    {open && <form action={action} method="get" className="project-picker-panel" id={panelId} aria-label="Project filter">
      <input type="search" ref={search} value={query} onChange={event => setQuery(event.target.value)}
        placeholder="Search projects" aria-label="Search projects" />
      <button className="project-picker-all" type="button" aria-pressed={draft.length === 0} onClick={() => setDraft([])}>
        All projects
        {draft.length === 0 && <span aria-hidden="true">✓</span>}
      </button>
      <div className="project-picker-options" role="group" aria-label="Available projects">
        {matching.map(option => <label className="project-picker-option" key={option.id}>
          <input type="checkbox" checked={draft.includes(option.id)} onChange={() => toggleProject(option.id)} />
          <span><strong>{option.label}</strong><small>{option.description}</small></span>
        </label>)}
        {matching.length === 0 && <p className="muted" role="status">No matching projects.</p>}
      </div>
      {at ? <input type="hidden" name="at" value={at} /> : minutes !== undefined && <input type="hidden" name="minutes" value={minutes} />}
      {options.filter(option => draft.includes(option.id)).map(option => (
        <input type="hidden" key={option.id} name="project" value={option.id} />
      ))}
      <div className="project-picker-footer">
        <span>{draft.length ? `${draft.length} selected` : "All projects"}</span>
        <button className="primary" type="submit">Apply</button>
      </div>
    </form>}
  </div>;
}
