# Oblique-Light Topography (OLT)

A browser tool that turns **four photos under oblique LED light** (one per LED
stick at 45°, 135°, 225°, 315°) plus a dark frame into a **slope map and a
relative height map** of flat, mostly transparent structures in a Petri dish,
e.g. lysis craters in agar or thin films. Everything runs locally in your
browser: no installation, no upload, the images never leave your device.

[Open the tool in its own tab :material-open-in-new:](tools/oblique-light-topography/index.html){ .md-button .md-button--primary target="_blank" }

## How it works

Four LED sticks around the dish light it at a grazing angle, one direction at
a time. Seen from above, transparent structures are almost invisible under such
light, **unless a white, diffuse background lies under the dish**. Light that
passes through a tilted surface is refracted, lands slightly shifted on the
background and makes that spot look brighter or darker, depending on the slope
**in the direction of the light**. Comparing the images from opposite sticks
gives the local slope; integrating the slopes gives a height map.

This is plain ray optics: refraction, closely related to classic oblique
illumination and schlieren imaging. It is *not* differential phase contrast
(DPC): DPC needs the light source inside the objective's aperture and relies
on interference with the direct light, which this geometry does not provide.

| Step | What happens |
|---|---|
| Dark frame | subtracted from every image |
| Projection shift | refraction in the dish bottom shifts the pattern on the background by Δ ≈ Σ tᵢ·tan(asin(cos β / nᵢ)) (≈ 1.8 mm for a 2 mm glass bottom); corrected pixel by pixel from the geometry |
| Normalisation | brightness falloff of each stick removed (robust local plane fit) |
| Differences | d₁ = (I₄₅ − I₂₂₅)/(I₄₅ + I₂₂₅), d₂ the same for 135°/315° |
| Gradient | from d₁, d₂ and the local light direction at each pixel (LEDs are close, so the direction varies across the dish) |
| Height | Frankot–Chellappa integration, low frequencies removed |

!!! warning "What the result is, and what it is not"
    The height map is a **relative shape without units**. The relation between
    signal and slope is not calibrated, and the sign is a convention
    (switchable). Phone JPEGs are 8-bit and processed by the phone, so results
    are qualitative to semi-quantitative. Metric topography needs a calibrated
    camera and an absolute reference (e.g. laser triangulation).

## Two ways to use it

=== "Analysis only (this website)"

    Load five photos (dark, 45°, 135°, 225°, 315°), mark the dish rim with
    three taps, choose the sample type and press *Analyse*. Views: pseudo-height,
    gradient direction, contour, differences, single images and a rotatable
    3D view; export as PNG or as height map (`.npy` + `.json`).

    Because this site is served over **HTTPS**, browsers do not allow it to
    talk to the illumination controller (plain HTTP on its own WiFi). Light
    control and the guided capture series are therefore available only in the
    second mode.

=== "With the illumination controller (ESP32)"

    The ESP32 opens its own WiFi **`OLT-ILLUM`** (password `oltillum`) and
    serves the same tool at **`http://192.168.4.1`**. There it also switches
    the LED sticks and guides the capture series step by step: dark frame,
    45°, 135°, 225°, 315°. Take a photo with the phone's camera app after each
    step (phone mounted; manual exposure, fixed ISO, white balance and focus).

## Embedded

<iframe src="../tools/oblique-light-topography/index.html" title="Oblique-Light Topography tool"
        style="width:100%; height:1400px; border:1px solid var(--md-default-fg-color--lightest); border-radius:6px;"
        allow="camera; fullscreen" loading="lazy"></iframe>
