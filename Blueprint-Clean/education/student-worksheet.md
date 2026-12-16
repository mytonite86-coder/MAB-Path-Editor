# Student worksheet

## Before you start

Open the program in M.A.B. and select **Open educational checker**. Record which results are PASS, FLAG or UNVERIFIABLE. Write down the indicated source lines and say what evidence would make each uncertain result measurable. Never run these exercises on a machine.

## 1. Compare part spacing

Open `spacing.nc`. Select millimeters, set plate thickness to 6 mm and select **Finished edges** for this synthetic exercise. Run checks. Record the measured gap and minimum. Increase the gap by shifting the second rectangle 3 mm in X. Keep the first rectangle fixed and preserve closure. Rerun the checker and compare. Switch input display to inches and compare the physical values.

## 2. Confirm intentional cuts

Open `open-paths.nc`. Run with the default contour evidence. Can you say why either path was left open? In process and contour inputs, record line 3 as intended closed. Record line 8 as an intentional rip cut. Save each record and rerun. Discuss why the same visual appearance can call for different advice.

## 3. Check cut order and missing evidence

Open `cut-order.nc`. Identify which contour encloses the other. Run checks without confirming a pierce or entering process limits. Record which geometry and order findings are still meaningful. Rearrange the two complete contours in a copy so the cutout comes first, then reimport and rerun.

## Exit ticket

Explain why a checker warning should not prevent an authorized classroom export. Name one condition the loaded G-code cannot establish about a physical cut.