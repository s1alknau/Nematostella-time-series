# 3D-Printed Parts — Galvo Box

The LSFT electronics live in one printed enclosure, the galvo box:

- the ESP32 for lasers and rotation,
- the UC2 galvo board,
- the ULN2003 stepper driver,
- both galvo drivers,
- the ±24 V supply.

Every part fits a 256 × 256 × 256 mm bed (Bambu Lab A1), and every file is already in print orientation.

> **Supports:** where a part needs support, use **tree supports**
> (Bambu Studio: *Support → Type → tree(auto)*). They touch the part only at
> a few points, come off cleanly, and keep the nut traps and counterbores free.

How the parts go together, with every screw, is in [Hardware & Assembly](hardware.md).

> **Source of truth:** the files are maintained in
> [napari-lsft/hardware/galvo-box](https://github.com/s1alknau/napari-lsft/tree/main/hardware/galvo-box)
> and copied here when the site is built.

## Parts

Each part is **rendered in your browser** from its STL. **Click a preview to open an interactive 3D viewer**: drag to rotate, scroll to zoom.

| Preview | File | Description | Qty |
|---------|------|-------------|-----|
| <span class="stl-thumb" data-stl="../STL/Korpus_v2.stl" data-title="Enclosure body"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="Enclosure body"></canvas></span> | [`Korpus_v2.stl`](STL/Korpus_v2.stl) | Enclosure body: 6 mm floor with counterbores, nut traps, foot pockets | 1 |
| <span class="stl-thumb" data-stl="../STL/Deckel_v2_flach.stl" data-title="Lid"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="Lid"></canvas></span> | [`Deckel_v2_flach.stl`](STL/Deckel_v2_flach.stl) | Lid with SMA access window and "Nematostella LSFT" engraving (printed upside down) | 1 |
| <span class="stl-thumb" data-stl="../STL/Schlitten_Treiber.stl" data-title="Driver sled"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="Driver sled"></canvas></span> | [`Schlitten_Treiber.stl`](STL/Schlitten_Treiber.stl) | Driver sled for the two galvo drivers | 1 |
| <span class="stl-thumb" data-stl="../STL/Treiber_Klemmrahmen_flach.stl" data-title="Clamp frame"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="Clamp frame"></canvas></span> | [`Treiber_Klemmrahmen_flach.stl`](STL/Treiber_Klemmrahmen_flach.stl) | Front clamp frame for the galvo drivers | 1 |
| <span class="stl-thumb" data-stl="../STL/Schlitten_Platinen.stl" data-title="Board shelf"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="Board shelf"></canvas></span> | [`Schlitten_Platinen.stl`](STL/Schlitten_Platinen.stl) | Board shelf with a 10 mm grid of Ø2.8 holes | 1 |
| <span class="stl-thumb" data-stl="../STL/Adapter_Netzteil.stl" data-title="PSU adapter"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="PSU adapter"></canvas></span> | [`Adapter_Netzteil.stl`](STL/Adapter_Netzteil.stl) | PSU adapter (H-frame) | 1 |
| <span class="stl-thumb" data-stl="../STL/Adapter_OSOYOO.stl" data-title="OSOYOO adapter"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="OSOYOO adapter"></canvas></span> | [`Adapter_OSOYOO.stl`](STL/Adapter_OSOYOO.stl) | Adapter plate for the OSOYOO ESP32 | 1 |
| <span class="stl-thumb" data-stl="../STL/Adapter_UC2_v2.stl" data-title="UC2 adapter"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="UC2 adapter"></canvas></span> | [`Adapter_UC2_v2.stl`](STL/Adapter_UC2_v2.stl) | Adapter plate for the UC2 galvo board | 1 |
| <span class="stl-thumb" data-stl="../STL/Adapter_ULN2003.stl" data-title="ULN2003 adapter"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="ULN2003 adapter"></canvas></span> | [`Adapter_ULN2003.stl`](STL/Adapter_ULN2003.stl) | Adapter plate for the ULN2003 stepper driver | 1 |
| <span class="stl-thumb" data-stl="../STL/Kabelblende_Netzteil_v2_2teilig.stl" data-title="Mains cable plate"><canvas class="stl-thumb-canvas" width="340" height="240" aria-label="Mains cable plate"></canvas></span> | [`Kabelblende_Netzteil_v2_2teilig.stl`](STL/Kabelblende_Netzteil_v2_2teilig.stl) | Two-part snap-in plate for the mains cable (both halves in one file) | 1 |

The screws, nuts and feet for these parts are listed in [Hardware & Assembly](hardware.md#hardware).
