UUID = zweisitzer@local
ZIP = build/$(UUID).shell-extension.zip

.PHONY: all zip install uninstall check check-shell clean
all: zip

build/ext/lease-shim.so: helper/lease-shim.c helper/drm-lease-v1.xml helper/build.sh
	bash helper/build.sh $@

zip: build/ext/lease-shim.so
	cp -r extension/. build/ext/
	rm -rf build/ext/__pycache__
	gnome-extensions pack --force --out-dir=build --extra-source=window.py --extra-source=seats.py \
		--extra-source=lease-shim.so --extra-source=system build/ext

install: zip
	gnome-extensions install --force $(ZIP)
	@echo "Installed. Log out and back in, then: gnome-extensions enable $(UUID)"

uninstall:
	@echo "First remove the system part:  sudo bash ~/.local/share/gnome-shell/extensions/$(UUID)/system/remove"
	@echo "Then the extension:            gnome-extensions uninstall $(UUID)"

check:
	python3 -B -m unittest discover -s tests -v
	bash tests/helper/run.sh

# Clicks through the icon and window in an invisible, separate GNOME desktop. Takes about 30 seconds.
check-shell: zip
	bash tests/shell/run.sh

clean:
	rm -rf build
