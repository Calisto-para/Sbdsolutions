import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

/* A dropdown that belongs to the SBD Solutions design system.

   A native <select> is drawn by the operating system once it is open: the list
   cannot be styled, so on Windows/Android it looked like a foreign control
   inside the enquiry card. This renders the trigger and the option list itself,
   in a portal with fixed positioning, so the menu is never clipped by a card, a
   panel or a scroll container and always paints above the surrounding content. */

const MENU_MAX = 288;
const GAP = 6;
const MARGIN = 12;
const MIN_WIDTH = 220;

export default function SelectField({
  id,
  value,
  onChange,
  options = [],
  placeholder = "Select an option",
  disabled = false,
  invalid = false,
  ariaLabel,
  className = "",
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState(null);
  const buttonRef = useRef(null);
  const menuRef = useRef(null);
  const generatedId = useId();
  const baseId = id || `select-${generatedId.replace(/[:]/g, "")}`;
  const menuId = `${baseId}-menu`;

  const selectedIndex = useMemo(
    () => options.findIndex((option) => option.value === value),
    [options, value]
  );
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null;

  const place = useCallback(() => {
    const button = buttonRef.current;
    if (!button || typeof window === "undefined") return;
    const rect = button.getBoundingClientRect();
    const measured = menuRef.current?.offsetHeight || Math.min(MENU_MAX, options.length * 44 + 12);
    const spaceBelow = window.innerHeight - rect.bottom - GAP - MARGIN;
    const spaceAbove = rect.top - GAP - MARGIN;
    const dropUp = measured > spaceBelow && spaceAbove > spaceBelow;
    const width = Math.min(Math.max(rect.width, MIN_WIDTH), window.innerWidth - MARGIN * 2);
    const left = Math.min(Math.max(MARGIN, rect.left), window.innerWidth - width - MARGIN);
    setPosition({
      left,
      width,
      top: dropUp ? Math.max(MARGIN, rect.top - GAP - measured) : rect.bottom + GAP,
      maxHeight: Math.max(140, Math.min(MENU_MAX, dropUp ? spaceAbove : spaceBelow)),
    });
  }, [options.length]);

  /* Measure after the menu is mounted so the first paint is already correct,
     then keep it anchored while the page scrolls or the window resizes. */
  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onScroll = () => place();
    const onResize = () => place();
    const onPointerDown = (event) => {
      const target = event.target;
      if (buttonRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, place]);

  const openMenu = () => {
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  };

  const choose = (index) => {
    const option = options[index];
    if (!option) return;
    onChange(option.value);
    setOpen(false);
    buttonRef.current?.focus();
  };

  const onButtonKeyDown = (event) => {
    if (disabled) return;
    const last = options.length - 1;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) => {
        if (current < 0) return step > 0 ? 0 : last;
        return Math.min(last, Math.max(0, current + step));
      });
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      if (!open) return;
      event.preventDefault();
      setActiveIndex(event.key === "Home" ? 0 : last);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) openMenu();
      else if (activeIndex >= 0) choose(activeIndex);
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
    }
  };

  /* Keep the highlighted option inside the scrollable menu. */
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const node = document.getElementById(`${baseId}-opt-${activeIndex}`);
    node?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, baseId]);

  const menu =
    open && position && typeof document !== "undefined"
      ? createPortal(
          <div
            id={menuId}
            role="listbox"
            ref={menuRef}
            className="sbd-select__menu"
            style={{
              left: `${position.left}px`,
              top: `${position.top}px`,
              width: `${position.width}px`,
              maxHeight: `${position.maxHeight}px`,
            }}
          >
            {options.map((option, index) => (
              <button
                key={option.value}
                id={`${baseId}-opt-${index}`}
                type="button"
                role="option"
                aria-selected={option.value === value}
                className={`sbd-select__option${index === activeIndex ? " is-active" : ""}`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => choose(index)}
              >
                <span>{option.label}</span>
                {/* The placeholder entry is a label, not a choice: no tick. */}
                {option.value === value && option.value !== "" ? (
                  <span className="sbd-select__check" aria-hidden="true">
                    ✓
                  </span>
                ) : null}
              </button>
            ))}
          </div>,
          document.body
        )
      : null;

  return (
    <div className={`sbd-select${open ? " is-open" : ""}${disabled ? " is-disabled" : ""} ${className}`.trim()}>
      <button
        type="button"
        id={baseId}
        ref={buttonRef}
        className={`sbd-select__button${selected ? "" : " is-placeholder"}${invalid ? " is-invalid" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-valuetext={selected ? selected.label : placeholder}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={onButtonKeyDown}
      >
        <span className="sbd-select__value">{selected ? selected.label : placeholder}</span>
        <svg
          className="sbd-select__chevron"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3.5 6l4.5 4.5L12.5 6" />
        </svg>
      </button>
      {menu}
    </div>
  );
}
