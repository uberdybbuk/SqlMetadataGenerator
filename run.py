import sys

import outlook


if __name__ == "__main__":
    try:
        sys.exit(outlook.main())
    except KeyboardInterrupt:
        print("\nDurduruldu.")
        sys.exit(130)
