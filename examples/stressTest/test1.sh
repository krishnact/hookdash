#!/bin/bash
python webhook_loadtest.py \
  --template payload.json.j2 \
  --endpoint http://10.44.4.150:9090/webhook/test \
  --header "Authorization: Bearer YOUR_TOKEN" \
  --receive-port 8080 \
  --receive-path /readTest \
  --rate 1 \
  --step 10 \
  --concurrency 500 \
  --drain 30