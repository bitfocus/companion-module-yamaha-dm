import { DM3, DM3Editor } from './DM3.js'
import type { DmInstanceTypes } from './DM.js'
import { Meter } from './meters.js'

export class TF1<TConfig extends DmInstanceTypes> extends DM3<TConfig> {
	public getModelName(): string {
		return 'TF1'
	}
	protected override getCacheModelName(): string {
		return 'TF'
	}
	protected override getSchemaModelName(): string {
		return 'TF'
	}
	protected createMeter(): Meter {
		return new TFMeter()
	}
}

export class TF3<TConfig extends DmInstanceTypes> extends TF1<TConfig> {
	public getModelName(): string {
		return 'TF3'
	}
}

export class TF5<TConfig extends DmInstanceTypes> extends TF1<TConfig> {
	public getModelName(): string {
		return 'TF5'
	}
}

export class TFRack<TConfig extends DmInstanceTypes> extends TF1<TConfig> {
	public getModelName(): string {
		return 'TFRack'
	}
}

class TFMeter extends Meter {
	constructor() {
		super('TF')
	}
}

export class TF1Editor<TConfig extends DmInstanceTypes> extends DM3Editor<TConfig> {
	public getModelName(): string {
		return 'TF1'
	}
	protected override getCacheModelName(): string {
		return 'TF'
	}
}
export class TF3Editor<TConfig extends DmInstanceTypes> extends TF1Editor<TConfig> {
	public getModelName(): string {
		return 'TF3'
	}
}
export class TF5Editor<TConfig extends DmInstanceTypes> extends TF1Editor<TConfig> {
	public getModelName(): string {
		return 'TF5'
	}
}
export class TFRackEditor<TConfig extends DmInstanceTypes> extends TF1Editor<TConfig> {
	public getModelName(): string {
		return 'TFRack'
	}
}

export class TFEditor<TConfig extends DmInstanceTypes> extends TF5Editor<TConfig> {
	public getModelName(): string {
		return 'TF'
	}
}
