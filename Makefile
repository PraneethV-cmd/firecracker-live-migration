# Firecracker live-migration demo. All targets run INSIDE the Lima VM
# (limactl shell fc; cd /project), except `lima-up` which you run on the Mac.

SHELL := /bin/bash
.PHONY: lima-up setup local-up demo test clean stop

# --- run this one on the macOS host ---
lima-up:            ## create + start the KVM-capable Lima VM
	limactl start --name=fc lima/firecracker.yaml
	@echo "Now: limactl shell fc  ->  cd /project  ->  make setup"

# --- everything below runs inside the Lima VM ---
setup:              ## check /dev/kvm, fetch pinned arm64 FC + kernel + rootfs
	sudo test -r /dev/kvm && echo "KVM OK" || (echo "NO /dev/kvm"; exit 1)
	command -v node >/dev/null || { echo "install node in the VM"; exit 1; }
	npm install
	bash scripts/fetch-assets.sh
	bash scripts/build-rootfs.sh

local-up:           ## start proxy + control-plane + worker-a + worker-b
	sudo -E node --import tsx src/control-plane/server.ts

demo:               ## run the connected-server migration demonstration
	node --import tsx demo/demo.ts

test:               ## unit + http tests (run anywhere, no KVM)
	node --test --import tsx test/logic.test.ts test/migration.test.ts test/http.test.ts

test-live:          ## LIVE reliability tests against a running `make local-up` stack.
	            ## Kills worker-b at the end — rerun local-up afterwards.
	node --test --import tsx test/live.test.ts

stop:               ## stop workers/control-plane started by local-up
	- pkill -f "src/control-plane/server.ts" || true
	- pkill -f firecracker || true

clean: stop         ## remove per-VM working dirs, netns, taps
	- sudo bash scripts/cleanup-net.sh || true
	rm -rf run
