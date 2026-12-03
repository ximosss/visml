interface IconProps {
  size?: number;
}

export function IconOverview({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="2" y="2" width="5" height="5" rx="1" />
      <rect x="9" y="2" width="5" height="5" rx="1" />
      <rect x="2" y="9" width="5" height="5" rx="1" />
      <rect x="9" y="9" width="5" height="5" rx="1" />
    </svg>
  );
}

export function IconCharts({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 13V3" />
      <path d="M2 13H14" />
      <path d="M4 10L7 6.5L10 8.5L13.5 4" />
    </svg>
  );
}

export function IconTable({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="2" y="2.5" width="12" height="11" rx="1.2" />
      <path d="M2 6H14M2 9.5H14M6.5 6V13.5" />
    </svg>
  );
}

export function IconCompare({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M4 3V13M4 3L2 5M4 3L6 5" />
      <path d="M12 13V3M12 13L10 11M12 13L14 11" />
    </svg>
  );
}

export function IconGroups({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
      <circle cx="5.5" cy="5.5" r="2.5" />
      <circle cx="11" cy="5.5" r="2" />
      <path d="M2 13C2 10.8 3.6 9.5 5.5 9.5C7.4 9.5 9 10.8 9 13" strokeLinecap="round" />
      <path d="M9.5 9.8C10.9 9.8 13.5 10.5 13.5 13" strokeLinecap="round" />
    </svg>
  );
}

export function IconArtifacts({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
      <path d="M8 2L13.5 5V11L8 14L2.5 11V5L8 2Z" />
      <path d="M2.5 5L8 8L13.5 5M8 8V14" />
    </svg>
  );
}

export function IconEpisodes({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 3.5H13.5V10.5H6L3 13V10.5H2.5V3.5Z" />
      <path d="M5.5 6.5H10.5M5.5 8.5H8.5" />
    </svg>
  );
}

export function IconHistory({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5V8L10.5 9.5" />
    </svg>
  );
}

export function IconPin({ pinned, size = 13 }: { pinned?: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill={pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.5 2.5H10.5L9.8 6.8L12 9H4L6.2 6.8L5.5 2.5Z" />
      <path d="M8 9V14" />
    </svg>
  );
}

export function IconExpand({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10 2.5H13.5V6M6 13.5H2.5V10M13.5 2.5L9.2 6.8M2.5 13.5L6.8 9.2" />
    </svg>
  );
}

export function IconSettings({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8V3.3M8 12.7V14.2M1.8 8H3.3M12.7 8H14.2M3.6 3.6L4.7 4.7M11.3 11.3L12.4 12.4M12.4 3.6L11.3 4.7M4.7 11.3L3.6 12.4" strokeLinecap="round" />
    </svg>
  );
}

export function IconSun({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <circle cx="8" cy="8" r="2.8" />
      <path d="M8 1.8V3.1M8 12.9V14.2M1.8 8H3.1M12.9 8H14.2M3.6 3.6L4.6 4.6M11.4 11.4L12.4 12.4M12.4 3.6L11.4 4.6M4.6 11.4L3.6 12.4" />
    </svg>
  );
}

export function IconMoon({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12.8 10.1A5.2 5.2 0 0 1 5.9 3.2A5.5 5.5 0 1 0 12.8 10.1Z" />
    </svg>
  );
}

export function IconSpark({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2L9.5 6.5L14 8L9.5 9.5L8 14L6.5 9.5L2 8L6.5 6.5L8 2Z" />
    </svg>
  );
}
