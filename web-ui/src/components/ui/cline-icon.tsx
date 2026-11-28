export function ClineIcon({ size = 20, className }: { size?: number; className?: string }): React.ReactElement {
	return (
		<svg width={size} height={size} className={className} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
			<rect x="1.5" y="1.5" width="97" height="97" rx="21" fill="#1d2021" stroke="#504945" stroke-width="3" />
			<path
				d="M36 20 Q26 20 26 30 V41 Q26 50 17 50 Q26 50 26 59 V70 Q26 80 36 80"
				fill="none"
				stroke="#fabd2f"
				stroke-width="8"
				stroke-linecap="round"
				stroke-linejoin="round"
			/>
			<rect x="44" y="22" width="42" height="16" rx="5" fill="#ebdbb2" />
			<rect x="44" y="42" width="42" height="16" rx="5" fill="#fe8019" />
			<rect x="44" y="62" width="42" height="16" rx="5" fill="#ebdbb2" />
			<circle cx="76" cy="50" r="4.5" fill="#1d2021" />
		</svg>
	);
}
