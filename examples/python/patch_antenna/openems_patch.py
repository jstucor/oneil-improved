"""Simulate the patch antenna defined in `patch_antenna.on` with OpenEMS.

Every dimension and material property comes from the Oneil model through the
Oneil Python API. Nothing is copied by hand: change the model (or pass
overrides on the command line) and the simulation follows.

    pip install oneil            # the Oneil Python package
    # install openEMS and CSXCAD with their Python bindings, see
    # https://docs.openems.de/python/install.html

    python openems_patch.py                     # baseline design
    python openems_patch.py eps_r=3.38 h=1.524  # what-if, model file untouched
    python openems_patch.py --dry-run           # print the geometry only

The OpenEMS setup follows the "Simple Patch Antenna" tutorial
(https://docs.openems.de/python/openEMS/Tutorials/Simple_Patch_Antenna.html).
"""

from __future__ import annotations

import argparse
import math
import os
import tempfile
from pathlib import Path

import oneil

MODEL = Path(__file__).with_name("patch_antenna.on")


def geometry(overrides: dict[str, str]) -> dict[str, float]:
    """Reads the antenna geometry from Oneil, in the units OpenEMS is set up for."""
    model = oneil.load(MODEL)
    result = model.eval(overrides)
    if not result.all_tests_passed:
        failed = [t["expression"] for t in result.tests if not t["passed"]]
        raise SystemExit(f"the Oneil model's checks failed: {failed}")

    return {
        # lengths in mm (the mesh below uses mm as its drawing unit)
        "patch_width": result.get("W", "mm"),
        "patch_length": result.get("L", "mm"),
        "substrate_width": result.get("W_sub", "mm"),
        "substrate_length": result.get("L_sub", "mm"),
        "substrate_thickness": result.get("h", "mm"),
        "feed_inset": result.get("x_feed", "mm"),
        # materials and excitation
        "eps_r": result.get("eps_r"),
        "tan_d": result.get("tan_d"),
        "feed_resistance": result.get("R_feed", "Ohm"),
        "f0": result.get("f_0", "Hz"),
    }


def simulate(g: dict[str, float], sim_path: str) -> dict[str, float]:
    """Runs OpenEMS and returns summary metrics of the S11 curve."""
    import numpy as np
    from CSXCAD import ContinuousStructure
    from openEMS import openEMS
    from openEMS.physical_constants import C0, EPS0

    f0 = g["f0"]
    fc = f0 / 2  # bandwidth of the Gaussian excitation

    fdtd = openEMS(NrTS=30000, EndCriteria=1e-4)
    fdtd.SetGaussExcite(f0, fc)
    fdtd.SetBoundaryCond(["MUR"] * 6)

    csx = ContinuousStructure()
    fdtd.SetCSX(csx)
    mesh = csx.GetGrid()
    mesh.SetDeltaUnit(1e-3)  # drawing unit: mm
    resolution = C0 / (f0 + fc) / 1e-3 / 20

    # simulation box: substrate plus a quarter wavelength of air on each side
    air = C0 / f0 / 1e-3 / 4
    sx, sy = g["substrate_length"] + 2 * air, g["substrate_width"] + 2 * air
    mesh.AddLine("x", [-sx / 2, sx / 2])
    mesh.AddLine("y", [-sy / 2, sy / 2])
    mesh.AddLine("z", [-air, g["substrate_thickness"] + air])

    # patch (centred on the origin, on top of the substrate)
    patch = csx.AddMetal("patch")
    h = g["substrate_thickness"]
    start = [-g["patch_length"] / 2, -g["patch_width"] / 2, h]
    stop = [g["patch_length"] / 2, g["patch_width"] / 2, h]
    patch.AddBox(priority=10, start=start, stop=stop)
    fdtd.AddEdges2Grid(dirs="xy", properties=patch, metal_edge_res=resolution / 2)

    # substrate, with loss from the loss tangent at f0
    kappa = g["tan_d"] * 2 * math.pi * f0 * EPS0 * g["eps_r"]
    substrate = csx.AddMaterial("substrate", epsilon=g["eps_r"], kappa=kappa)
    start = [-g["substrate_length"] / 2, -g["substrate_width"] / 2, 0]
    stop = [g["substrate_length"] / 2, g["substrate_width"] / 2, h]
    substrate.AddBox(priority=0, start=start, stop=stop)
    mesh.AddLine("z", np.linspace(0, h, 5))

    # ground plane
    ground = csx.AddMetal("ground")
    start[2] = stop[2] = 0
    ground.AddBox(priority=10, start=start, stop=stop)

    # lumped feed port, inset from the patch edge along x
    x_feed = -g["patch_length"] / 2 + g["feed_inset"]
    port = fdtd.AddLumpedPort(
        1, g["feed_resistance"], [x_feed, 0, 0], [x_feed, 0, h], "z", 1.0, priority=5, edges2grid="xy"
    )

    mesh.SmoothMeshLines("all", resolution, 1.4)

    fdtd.Run(sim_path, verbose=3, cleanup=True)

    freq = np.linspace(max(1e6, f0 - fc), f0 + fc, 401)
    port.CalcPort(sim_path, freq)
    s11 = port.uf_ref / port.uf_inc
    s11_db = 20 * np.log10(np.abs(s11))

    best = int(np.argmin(s11_db))
    below = freq[s11_db < -10]
    return {
        "f_res_GHz": freq[best] / 1e9,
        "S11_min_dB": float(s11_db[best]),
        "bw_10dB_MHz": float((below.max() - below.min()) / 1e6) if below.size else 0.0,
        "S11_at_f0_dB": float(np.interp(f0, freq, s11_db)),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("overrides", nargs="*", help="name=value pairs, e.g. eps_r=3.38 'h=1.524 :mm'")
    parser.add_argument("--dry-run", action="store_true", help="print the geometry from Oneil and stop")
    args = parser.parse_args()

    overrides = dict(item.split("=", 1) for item in args.overrides)
    g = geometry(overrides)

    print("Geometry from Oneil:")
    for key, value in g.items():
        print(f"  {key:20s} {value:.6g}")
    if args.dry_run:
        return

    sim_path = os.path.join(tempfile.gettempdir(), "oneil_patch_antenna")
    metrics = simulate(g, sim_path)

    print("Simulated:")
    for key, value in metrics.items():
        print(f"  {key:20s} {value:.4g}")
    detuning = 100 * (metrics["f_res_GHz"] * 1e9 - g["f0"]) / g["f0"]
    print(f"Resonance is {detuning:+.1f}% from the Oneil design frequency.")


if __name__ == "__main__":
    main()
