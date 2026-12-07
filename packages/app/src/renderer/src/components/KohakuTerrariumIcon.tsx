import React from 'react'
import { SvgIcon, type SvgIconProps } from '@mui/material'

// The icon KohakuTerrarium shows beside "Terrarium" in its app switch (i-carbon-network-4 in
// Kohaku-Lab/KohakuTerrarium, src/kohakuterrarium-frontend/src/components/shell/rail/RailAppSwitch.vue).
// It is Carbon's network--4, from packages/icons/src/svg/32/network--4.svg in
// carbon-design-system/carbon (Apache-2.0) at ffcc6159dc6719a89be880be7a869f96e3009db8.
// The mark spans x 2..32 and y 2..30 of its 32-unit grid; the viewBox centres it and pads it as
// Material icons pad theirs (20 of 24 px), so it sits level with the other activity bar icons.
const HUB =
  'M28,12a3.9962,3.9962,0,0,0-3.8579,3H19.8579a3.9655,3.9655,0,0,0-5.4914-2.6426L11.19,8.3872A3.9626,3.9626,0,0,0,12,6a4,4,0,1,0-4,4,3.96,3.96,0,0,0,1.6338-.3574l3.176,3.97a3.9239,3.9239,0,0,0,0,4.7744l-3.1758,3.97A3.96,3.96,0,0,0,8,22a4,4,0,1,0,4,4,3.9624,3.9624,0,0,0-.81-2.3872l3.1758-3.97A3.9658,3.9658,0,0,0,19.8579,17h4.2842A3.9934,3.9934,0,1,0,28,12ZM6,6A2,2,0,1,1,8,8,2.0023,2.0023,0,0,1,6,6ZM8,28a2,2,0,1,1,2-2A2.0023,2.0023,0,0,1,8,28Zm8-10a2,2,0,1,1,2-2A2.0023,2.0023,0,0,1,16,18Zm12,0a2,2,0,1,1,2-2A2.0023,2.0023,0,0,1,28,18Z'

const KohakuTerrariumIcon: React.FC<SvgIconProps> = (props) => (
  <SvgIcon viewBox="-1 -2 36 36" {...props}>
    <circle cx="21" cy="26" r="2" />
    <circle cx="21" cy="6" r="2" />
    <circle cx="4" cy="16" r="2" />
    <path d={HUB} />
  </SvgIcon>
)

export default KohakuTerrariumIcon
