import type { SVGProps } from "react";

interface IconProps extends SVGProps<SVGSVGElement> {
  size?: number;
}

export function LockIcon(props: IconProps): JSX.Element {
  return <Svg {...props}><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /><path d="M12 14v3" /></Svg>;
}

function Svg({ size = 16, children, className = "", ...props }: IconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
      {...props}
    >
      {children}
    </svg>
  );
}

export function SparklesIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 3.5l1.7 4.3 4.3 1.7-4.3 1.7L12 15.5l-1.7-4.3L6 9.5l4.3-1.7L12 3.5z" />
      <path d="M18.5 14.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1z" />
      <path d="M5.5 15.5l.7 1.6 1.6.7-1.6.7-.7 1.6-.7-1.6-1.6-.7 1.6-.7.7-1.6z" />
    </Svg>
  );
}

export function SendIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 19V5" />
      <path d="M5 12l7-7 7 7" />
    </Svg>
  );
}

export function StopIcon(props: IconProps): JSX.Element {
  return (
    <Svg strokeWidth={0} fill="currentColor" {...props}>
      <rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" />
    </Svg>
  );
}

export function BrandMark({ size = 20, className = "" }: IconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <rect x="3" y="3" width="18" height="18" rx="5" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.75" />
      <path d="M8 9.5h8M8 13.5h5.5M15.5 13.5l1.5 1.5-2.5 2.5-1.5-1.5 2.5-2.5z" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function CardIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="5" width="18" height="14" rx="2.5" />
      <path d="M7 10h10M7 14h6" />
    </Svg>
  );
}

export function DocumentIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </Svg>
  );
}

export function LayersIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 3 3 8l9 5 9-5-9-5Z" />
      <path d="m3 12 9 5 9-5" />
      <path d="m3 16 9 5 9-5" />
    </Svg>
  );
}

export function DraftIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v4l2.5 1.5" />
    </Svg>
  );
}

export function ArchiveIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </Svg>
  );
}

export function SearchIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </Svg>
  );
}

export function PlusIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

export function ArrowUpIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 19V5" />
      <path d="M5 12l7-7 7 7" />
    </Svg>
  );
}

export function ArrowDownIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 5v14" />
      <path d="M19 12l-7 7-7-7" />
    </Svg>
  );
}

export function PipelineIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="4.5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19.5" cy="12" r="2" />
      <path d="M6.5 12h3.5M14 12h3.5" />
    </Svg>
  );
}

export function SunIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </Svg>
  );
}

export function MoonIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M20.35 15.35A8.5 8.5 0 0 1 8.65 3.65a8.5 8.5 0 1 0 11.7 11.7Z" />
    </Svg>
  );
}

export function PanelLeftIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </Svg>
  );
}

export function EditIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </Svg>
  );
}

export function EyeIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
      <circle cx="12" cy="12" r="2.5" />
    </Svg>
  );
}

export function LinkIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M10 13a5 5 0 0 0 7.54.54l2.5-2.5a5 5 0 0 0-7.07-7.07l-1.5 1.5" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-2.5 2.5a5 5 0 0 0 7.07 7.07l1.5-1.5" />
    </Svg>
  );
}

export function TrashIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M3 6h18M8 6V4h8v2M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14" />
    </Svg>
  );
}

export function CheckIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m5 12 4.5 4.5L19 7" />
    </Svg>
  );
}

export function AlertIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 9v4M12 17h.01" />
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
    </Svg>
  );
}

export function InfoIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16v-4M12 8h.01" />
    </Svg>
  );
}

export function XIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M18 6 6 18M6 6l12 12" />
    </Svg>
  );
}

export function TagIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z" />
      <circle cx="7" cy="7" r="1" fill="currentColor" />
    </Svg>
  );
}

export function HomeIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M3 10.5 12 3l9 7.5" />
      <path d="M5 9.5V20h14V9.5" />
    </Svg>
  );
}

export function KeyboardIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="2" y="6" width="20" height="12" rx="2" />
      <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" />
    </Svg>
  );
}

export function SpinnerIcon({ className = "", ...props }: IconProps): JSX.Element {
  return (
    <Svg className={`animate-spin ${className}`} {...props}>
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </Svg>
  );
}

export function HeadingIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M6 5v14M18 5v14M6 12h12" />
    </Svg>
  );
}

export function BoldIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M6 4h8a4 4 0 0 1 0 8H6zM6 12h9a4 4 0 0 1 0 8H6z" />
    </Svg>
  );
}

export function ItalicIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M19 4h-9M14 20H5M15 4 9 20" />
    </Svg>
  );
}

export function QuoteIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.5-4 5" />
      <path d="M19 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.5-4 5" />
    </Svg>
  );
}

export function ListIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
    </Svg>
  );
}

/** 有序列表：1/2/3 数字 + 横线，与 ListIcon 成对表达两种列表。 */
export function OrderedListIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M10 6h11M10 12h11M10 18h11" />
      <path d="M4.5 4.5l1-1v4.5M3.5 8h3" />
      <path d="M3.5 10.5h3l-3 3.5h3" />
      <path d="M3.5 16h3v2h-2.5M6.5 18v2h-3" />
    </Svg>
  );
}

export function CodeIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m8 17-5-5 5-5M16 7l5 5-5 5" />
    </Svg>
  );
}

export function LayoutGridIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </Svg>
  );
}

export function FolderIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2.5h7.5A2.5 2.5 0 0 1 21 9v8.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11Z" />
    </Svg>
  );
}

export function UploadIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="m17 8-5-5-5 5M12 3v12" />
    </Svg>
  );
}

export function FileIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </Svg>
  );
}

export function FileTextIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </Svg>
  );
}

export function ImageIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 16-5-5-4 4-3-3-6 6" />
    </Svg>
  );
}

export function FilmIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m10 9 5 3-5 3V9Z" />
    </Svg>
  );
}

export function PackageIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" />
      <path d="M12 12 4 7.5M12 12l8-4.5M12 12v9" />
    </Svg>
  );
}

export function ExternalLinkIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M14 4h6v6M10 14 20 4" />
      <path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
    </Svg>
  );
}

export function FolderOpenIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2.5h7.5A2 2 0 0 1 20.5 8.5V10H6.5L3 18V6.5Z" />
      <path d="m4.2 19 2.7-7.5A1.5 1.5 0 0 1 8.3 10.5h12.2a1 1 0 0 1 .95 1.32l-2 6A1.5 1.5 0 0 1 18.03 19H4.2Z" />
    </Svg>
  );
}

export function ArrowLeftIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m12 19-7-7 7-7M19 12H5" />
    </Svg>
  );
}

export function ArrowRightIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m12 5 7 7-7 7M5 12h14" />
    </Svg>
  );
}

export function ChevronDownIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  );
}

export function PanelRightIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
    </Svg>
  );
}

export function HistoryIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </Svg>
  );
}

export function ArrowUpRightIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M7 17 17 7M9 7h8v8" />
    </Svg>
  );
}

export function ArrowDownLeftIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M17 7 7 17M15 17H7V9" />
    </Svg>
  );
}

export function HighlighterIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m9 11-6 6v3h9l3-3" />
      <path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" />
    </Svg>
  );
}

export function SettingsIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </Svg>
  );
}

export function TableIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 10h18M9 10v10M15 10v10" />
    </Svg>
  );
}

export function TypeIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M4 7V4h16v3M9 20h6M12 4v16" />
    </Svg>
  );
}

export function HashIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />
    </Svg>
  );
}

export function CheckSquareIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <path d="m8.5 12 2.5 2.5 4.5-5" />
    </Svg>
  );
}

export function CalendarIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </Svg>
  );
}

export function ArrowUpDownIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m7 15 3 3 3-3M10 18V6M17 9l-3-3-3 3M14 6v12" />
    </Svg>
  );
}

export function EyeOffIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
      <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
      <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
      <path d="m2 2 20 20" />
    </Svg>
  );
}

export function RefreshIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
    </Svg>
  );
}

export function ChevronRightIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m9 6 6 6-6 6" />
    </Svg>
  );
}

export function MoreHorizontalIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M5 12h.01M12 12h.01M19 12h.01" />
    </Svg>
  );
}

export function EraserIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m7 21-4.3-4.3a2 2 0 0 1 0-2.8l9.6-9.6a2 2 0 0 1 2.8 0l5.6 5.6a2 2 0 0 1 0 2.8L13 20" />
      <path d="M22 21H7" />
      <path d="m5 11 9 9" />
    </Svg>
  );
}

export function SaveIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
      <path d="M7 3v4a1 1 0 0 0 1 1h7" />
    </Svg>
  );
}

export function CopyIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="8" y="8" width="14" height="14" rx="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </Svg>
  );
}

export function FilterIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M22 3H2l8 9.46V19l4 2v-9.54L22 3z" />
    </Svg>
  );
}

/** 高密度网格（3×3），与 LayoutGridIcon（2×2）成对表达网格密度切换。 */
export function GridCompactIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="3" width="18" height="18" rx="1.5" />
      <path d="M9 3v18M15 3v18M3 9h18M3 15h18" />
    </Svg>
  );
}

/** 画布视图：四角框线 + 内部卡片，表达可平移缩放的无限画布。 */
export function CanvasIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </Svg>
  );
}

/** 回到内容：视口适配全部画布项（四角框线 + 中心点）。 */
export function FitIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** 新建组框：虚线框 + 加号。 */
export function GroupPlusIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="5" width="18" height="14" rx="2" strokeDasharray="3.5 3" />
      <path d="M12 9.5v5M9.5 12h5" />
    </Svg>
  );
}

/** 解组：成员脱离组框（箭头穿出虚线框）。 */
export function UngroupIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="10" width="11" height="11" rx="2" strokeDasharray="3 2.5" />
      <path d="M13 11l8-8M15 3h6v6" />
    </Svg>
  );
}

/** 流程图视图：顶部节点向下分支连接两个子节点（大纲树 → 流程图）。 */
export function DiagramIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="8.5" y="3" width="7" height="5" rx="1.5" />
      <rect x="3" y="16" width="7" height="5" rx="1.5" />
      <rect x="14" y="16" width="7" height="5" rx="1.5" />
      <path d="M12 8v2.5M6.5 16v-3M17.5 16v-3M6.5 13h11" />
    </Svg>
  );
}

/** 手绘白板：斜握铅笔 + 波浪笔迹（sketches 域，区别于画布画笔 PenIcon）。 */
export function SketchIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M15.5 3.5a2.12 2.12 0 0 1 3 3L8 17l-4.5 1.5L5 14 15.5 3.5z" />
      <path d="M3.5 21c1.5-1.5 3.5-1.5 5 0s3.5 1.5 5 0 3.5-1.5 5 0" />
    </Svg>
  );
}

/** DrawIO 图表：判定菱形经连接线指向矩形节点（drawio 域导航入口）。 */
export function DrawioIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 2.5l4.25 4.25L12 11 7.75 6.75 12 2.5z" />
      <path d="M12 11v5" />
      <rect x="8.5" y="16" width="7" height="5.5" rx="1.5" />
    </Svg>
  );
}

/** 选择模式：箭头光标（画布白板四模式之「选择」）。 */
export function MousePointer2Icon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="m4 4 7.07 17 2.51-7.39L21 11.07 4 4z" />
    </Svg>
  );
}

/** 画笔模式：斜握铅笔（画布白板四模式之「画笔」）。 */
export function PenIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
    </Svg>
  );
}

/** 撤销：回弯箭头指向左（会话内笔画操作栈）。 */
export function UndoIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M3 7v6h6" />
      <path d="M21 17a9 9 0 0 0-15-6.7L3 13" />
    </Svg>
  );
}

/** 重做：回弯箭头指向右（会话内笔画操作栈）。 */
export function RedoIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M21 7v6h-6" />
      <path d="M3 17a9 9 0 0 1 15-6.7L21 13" />
    </Svg>
  );
}

/** 集成/外接设备：电源插头（设置·集成分区，Zotero 本地接收服务）。 */
export function PlugIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M9 3v5M15 3v5" />
      <path d="M6 8h12v2.5a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8Z" />
      <path d="M12 16.5V21" />
    </Svg>
  );
}

/** 矩形（白板形状工具）。 */
export function SquareIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="4" y="4" width="16" height="16" rx="1.5" />
    </Svg>
  );
}

/** 圆形 / 椭圆（白板形状工具）。 */
export function CircleIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8" />
    </Svg>
  );
}

/** 菱形（白板形状工具）。 */
export function DiamondIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 3 21 12 12 21 3 12 12 3Z" />
    </Svg>
  );
}

/** 三角形（白板形状工具）。 */
export function TriangleIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 4 21 19H3L12 4Z" />
    </Svg>
  );
}

/** 直线（白板形状工具）。 */
export function LineIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M5 19 19 5" />
    </Svg>
  );
}

/** PDF 截图模式：四角框线 + 内部虚线选区框，表达框选页面区域。 */
export function ScreenShotIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3" />
      <rect x="8" y="8" width="8" height="8" rx="1" strokeDasharray="2.6 2.6" />
    </Svg>
  );
}

/** 网页资源：地球（经纬球面），用于资料库 web 分类图标。 */
export function GlobeIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3a13.5 13.5 0 0 0 0 18a13.5 13.5 0 0 0 0-18" />
    </Svg>
  );
}

/** 音频资源：音符，用于资料库 audio 分类图标。 */
export function MusicIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M9 18V6l11-2v12" />
      <circle cx="6.5" cy="18.5" r="2.5" />
      <circle cx="17.5" cy="16.5" r="2.5" />
    </Svg>
  );
}

/** 日记：摊开的书页 + 笔尖（diary 域导航入口）。 */
export function DiaryIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 6.5c-1.8-1.4-4.2-2-7-2v13c2.8 0 5.2.6 7 2 1.8-1.4 4.2-2 7-2v-13c-2.8 0-5.2.6-7 2Z" />
      <path d="M12 6.5v13" />
      <path d="M7.5 9.5h2M7.5 12.5h2" />
    </Svg>
  );
}

/** 待办：勾选方框 + 条目横线（todos 域导航入口，区别于编辑器工具条的 CheckSquareIcon）。 */
export function TodoIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="4.5" width="6.5" height="6.5" rx="1.5" />
      <path d="m4.5 7.75 1.5 1.5 2.5-2.5" />
      <path d="M13 7.5h8M3 15h18M3 19h13" />
    </Svg>
  );
}

/** 回顾：历史时钟 + 逆时针箭头（review 域导航入口，翻看旧笔记卡片）。 */
export function ReviewIcon(props: IconProps): JSX.Element {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l4 2" />
    </Svg>
  );
}
