# Model weights are not stored in git

`*.pt` files under `cv/models/` are ignored by git (since Phase 1 / Q4). The weights were previously
committed (about 6.7 MB each); they are build artifacts, so they belong in artifact/object storage, not
in source control.

## Where the code expects them (paths are relative to the backend directory)

| File | Loaded by | Notes |
|---|---|---|
| `cv/models/merged_v2_yolov8n_seg/best.pt` | `damage_detector.py` | 30-class damage model, **required at runtime** |
| `cv/models/parts_v1_yolov8n_seg/best.pt` | `parts_segmenter.py` | 13-class parts model. Was never in git; copy it from the training machine |
| `cv/models/coco_yolov8n/yolov8n.pt` | `vehicle_detector.py` | stock COCO checkpoint, downloadable from the Ultralytics releases |
| `cv/models/merged_v1_yolov8n_seg/best.pt`, `cv/models/baseline_yolov8n_seg_damage/best.pt` | nothing at runtime | historical checkpoints, keep only for reference |

## Integrity (SHA-256 of the files as they were last committed)

```
08f9269ece6a7fc89e5ec720573b79bd964fd1c52b1478daab09c7dd96b2da68  merged_v2_yolov8n_seg/best.pt
b59ad4b63c447c5144ddc99861e4cab0ef54ad329d8ecc4a46600a2da706114f  merged_v1_yolov8n_seg/best.pt
4e635a0fa6271cec5ca6ccfbf367d1c8c21551064234ade2a2211310e6aa07cc  baseline_yolov8n_seg_damage/best.pt
```

## Recommended storage

Put each released model in object storage (S3-compatible bucket, or a GitHub Release asset) under a
versioned key, e.g. `models/merged_v2_yolov8n_seg/2026-xx-xx/best.pt`, keep the SHA-256 next to it, and have
the deploy step download and verify it into the path above.

## WARNING: deploying with `git pull`

The commit that stops tracking these files will **delete them from the working tree** of any checkout that
pulls it. If a server is updated with `git pull`, back up `cv/models/**/best.pt` first and restore it after.
Servers updated by file copy (SFTP/rsync) are not affected. Do this before the first deploy of this branch.
